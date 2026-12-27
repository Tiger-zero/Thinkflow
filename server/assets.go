package server

import (
	"crypto/sha256"
	"encoding/hex"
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
			scope := requestScope{BaseInstanceID: r.Header.Get("X-Thinkflow-Instance"), BaseUserID: r.Header.Get("X-Thinkflow-User")}
			if err := scope.verify(r.Context(), a.db, actorID(r)); err != nil {
				return err
			}
			return fn(w, r)
		})
	}
	mux.HandleFunc("POST /api/assets", scoped(a.uploadAsset))
	mux.HandleFunc("GET /api/assets/{id}", scoped(a.getAsset))
}

var assetType = regexp.MustCompile(`^[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+$`)

func (a *App) uploadAsset(w http.ResponseWriter, r *http.Request) error {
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
	staging := filepath.Join(a.assetDir, ".incoming")
	if err := os.MkdirAll(staging, 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(staging, "upload-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	digest := sha256.New()
	size, err := io.Copy(io.MultiWriter(file, digest), io.LimitReader(part, a.maxUpload+1))
	if err == nil && size <= a.maxUpload {
		err = file.Sync()
	}
	closeErr := file.Close()
	if size > a.maxUpload {
		return fail(413, "文件超过大小限制")
	}
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if _, err = mr.NextPart(); err != io.EOF {
		return fail(400, "每次仅可上传一个文件")
	}
	sha := hex.EncodeToString(digest.Sum(nil))
	path := assetPath(a.assetDir, sha)
	var id string
	ctx := r.Context()
	// Slow client streams do not consume a DB connection or hold up a backup.
	err = a.write(ctx, func(tx pgx.Tx) error {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return err
		}
		if err := os.Rename(file.Name(), path); err != nil {
			return err
		}
		if err := syncDir(filepath.Dir(path)); err != nil {
			return err
		}
		if err := syncDir(a.assetDir); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `INSERT INTO assets(owner_id,name,mime,size,sha256) VALUES($1,$2,$3,$4,$5) RETURNING id`, actorID(r), name, kind, size, sha).Scan(&id)
	})
	if err != nil {
		return err
	}
	return respond(w, 201, M{"id": id, "name": name, "mime": kind})
}

type assetFile struct {
	name, kind, sha string
	size            int64
}

func (f *assetFile) scan(row pgx.Row) error {
	return row.Scan(&f.name, &f.kind, &f.sha, &f.size)
}

func (a *App) getAsset(w http.ResponseWriter, r *http.Request) error {
	var asset assetFile
	err := asset.scan(a.db.QueryRow(r.Context(), "SELECT name,mime,sha256,size FROM assets WHERE id=$1 AND owner_id=$2", r.PathValue("id"), actorID(r)))
	if errors.Is(err, pgx.ErrNoRows) {
		return fail(404, "附件不存在")
	}
	if err != nil {
		return err
	}
	return a.serveAsset(w, r, asset)
}

// Authorization and auditing finish before opening or streaming the file.
func (a *App) serveAsset(w http.ResponseWriter, r *http.Request, asset assetFile) error {
	name, kind, sha, size := asset.name, asset.kind, asset.sha, asset.size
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
	http.ServeContent(w, r, name, info.ModTime(), f)
	return nil
}
