package server

import (
	"bytes"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
)

func assetPath(root, sha string) string { return filepath.Join(root, sha[:2], sha[2:]) }
func syncDir(dir string) error {
	file, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer file.Close()
	return file.Sync()
}

func (a *App) registerAssets(mux *http.ServeMux) {
	scoped := func(fn handler) http.HandlerFunc {
		return a.handle(func(w http.ResponseWriter, r *http.Request) error {
			if err := checkWorkspace(r, a.db); err != nil {
				return err
			}
			return fn(w, r)
		})
	}
	mux.HandleFunc("POST /api/assets", scoped(a.uploadAsset))
	mux.HandleFunc("GET /api/assets/images", scoped(a.recentImages))
	mux.HandleFunc("GET /api/assets/{id}", scoped(a.getAsset))
	mux.HandleFunc("GET /api/assets/{id}/text", scoped(a.imageText))
	mux.HandleFunc("PUT /api/assets/{id}/text", scoped(a.imageText))
}

var assetType = regexp.MustCompile(`^[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+$`)

func (a *App) uploadAsset(w http.ResponseWriter, r *http.Request) error {
	c, err := newCreation(r, "asset", false)
	if err != nil {
		return err
	}
	mr, err := r.MultipartReader()
	if err != nil {
		return fail(400, "请选择附件")
	}
	part, err := mr.NextPart()
	if err != nil || part.FileName() == "" {
		return fail(400, "请选择附件")
	}
	name := filepath.Base(strings.ReplaceAll(part.FileName(), "\\", "/"))
	if chars := []rune(name); len(chars) > 240 {
		name = string(chars[:240])
	}
	kind, _, err := mime.ParseMediaType(part.Header.Get("Content-Type"))
	if err != nil || !assetType.MatchString(kind) {
		kind = "application/octet-stream"
	}
	stage, err := a.newStage()
	if err != nil {
		return err
	}
	defer stage.close()
	ctx := r.Context()
	var hint imageSize
	f, err := stageAsset(ctx, stage.dir, part, name, kind, a.maxUpload, &hint)
	if err != nil {
		return err
	}
	if _, err = mr.NextPart(); err != io.EOF {
		return fail(400, "每次仅可上传一个文件")
	}
	if err = c.fingerprint(name, kind, f.SHA256); err != nil {
		return err
	}
	c.id = f.ID
	// Reading a slow upload never holds a database connection or backup lock.
	err = a.write(ctx, func(tx pgx.Tx) error {
		if err := checkWorkspace(r, tx); err != nil {
			return err
		}
		if replay, err := c.claim(ctx, tx); err != nil || replay {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO assets(id,owner_id,name,mime,size,sha256) VALUES($1,$2,$3,$4,$5,$6)`, f.ID, c.owner, name, kind, f.Size, f.SHA256); err != nil {
			return err
		}
		return stage.publish(ctx, c.instance, []stagedAsset{f})
	})
	if err != nil {
		return err
	}
	stage.committed = true
	if f.ID == c.id {
		a.thumbnails.preheat(assetPath(a.assetDir, f.SHA256), f.SHA256, kind, f.Size)
	}
	// A replay returns the original ID. Layout hints never enter the fingerprint.
	result := M{"id": c.id, "name": name, "mime": kind}
	if hint.width > 0 && hint.height > 0 {
		result["width"], result["height"] = hint.width, hint.height
	}
	return respond(w, 201, result)
}

func (a *App) getAsset(w http.ResponseWriter, r *http.Request) error {
	row := a.db.QueryRow(r.Context(), "SELECT name,mime,sha256,size FROM assets WHERE id=$1 AND owner_id=$2", r.PathValue("id"), ownerID(r))
	return a.serveAsset(w, r, row)
}

type assetFile struct {
	name, kind, sha string
	size            int64
}

func (f *assetFile) scan(row pgx.Row) error {
	return row.Scan(&f.name, &f.kind, &f.sha, &f.size)
}

func (a *App) serveAsset(w http.ResponseWriter, r *http.Request, row pgx.Row) error {
	var file assetFile
	err := file.scan(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return fail(404, "附件不存在")
	}
	if err != nil {
		return err
	}
	return a.streamAsset(w, r, file)
}

func (a *App) streamAsset(w http.ResponseWriter, r *http.Request, file assetFile) error {
	name, kind, sha, size := file.name, file.kind, file.sha, file.size
	f, err := os.Open(assetPath(a.assetDir, sha))
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() != size {
		return fail(500, "附件不可用")
	}
	disp := "attachment"
	w.Header().Set("Content-Type", "application/octet-stream")
	switch kind {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif":
		disp = "inline"
		w.Header().Set("Content-Type", kind)
	}
	w.Header().Set("Content-Disposition", disp+"; filename*=UTF-8''"+url.PathEscape(name))
	if assetType.MatchString(kind) {
		w.Header().Set("X-Asset-Type", kind)
	}
	w.Header().Set("Cache-Control", "private, no-store")
	var content io.ReadSeeker = f
	if r.URL.Query().Get("thumbnail") == "1" {
		if data := a.thumbnails.get(r.Context(), f, sha, kind, size); data != nil {
			content = bytes.NewReader(data)
		}
	}
	http.ServeContent(w, r, name, info.ModTime(), content)
	return nil
}

func (a *App) recentImages(w http.ResponseWriter, r *http.Request) error {
	rows, err := a.db.Query(r.Context(), `SELECT id,name,mime FROM assets
		WHERE owner_id=$1 AND mime IN ('image/png','image/jpeg','image/gif','image/webp','image/avif')
		ORDER BY used_at DESC NULLS LAST,id LIMIT 36`, ownerID(r))
	if err != nil {
		return err
	}
	defer rows.Close()
	result := []M{}
	for rows.Next() {
		var id, name, mimeType string
		if err = rows.Scan(&id, &name, &mimeType); err != nil {
			return err
		}
		result = append(result, M{"id": id, "name": name, "mime": mimeType})
	}
	if err = rows.Err(); err != nil {
		return err
	}
	return respond(w, http.StatusOK, result)
}
