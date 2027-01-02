package server

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"unicode"
)

const (
	maxPortableSize   = 128 << 20
	maxPortableDoc    = 8 << 20
	maxPortableAssets = 500
)

type portableAsset struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	MIME   string `json:"mime"`
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

type portableManifest struct {
	Format         string          `json:"format"`
	Version        int             `json:"version"`
	Title          string          `json:"title"`
	PageID         string          `json:"pageId"`
	Origin         string          `json:"origin"`
	DocumentSHA256 string          `json:"documentSha256"`
	Assets         []portableAsset `json:"assets"`
	ExternalLinks  []string        `json:"externalLinks"`
	Warnings       []string        `json:"warnings"`
}

type portableFile struct {
	name string
	data []byte
}

type portablePackage struct {
	files  []portableFile
	assets []portableAsset
}

func assetExtension(mime string) string {
	switch mime {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif":
		return strings.TrimPrefix(mime, "image/")
	case "application/pdf":
		return "pdf"
	}
	return "bin"
}

func portableAssetID(n editorNode) string {
	id, _ := n.Attrs["assetId"].(string)
	if id == "" {
		src, _ := n.Attrs["src"].(string)
		if src == "" {
			src, _ = n.Attrs["href"].(string)
		}
		id = strings.TrimPrefix(src, "/api/assets/")
	}
	return strings.ToLower(id)
}

// The v1 reader compares the manifest origin to the browser's URL.origin,
// which omits explicit default ports and lowercases DNS names.
func portableOrigin(u *url.URL) string {
	host := strings.ToLower(u.Host)
	if u.Scheme == "http" {
		host = strings.TrimSuffix(host, ":80")
	}
	if u.Scheme == "https" {
		host = strings.TrimSuffix(host, ":443")
	}
	return u.Scheme + "://" + host
}

// An absolute same-origin link may reference an attachment even when the
// version_assets index only recorded a normal HTTPS link at save time.
func portableHref(raw, origin string) string {
	if !validDocumentLink(raw) {
		return ""
	}
	// Match web/links.ts. Never turn credentials, a query, an escaped or
	// normalized path, or a malformed fragment into a local reference.
	if u, err := url.Parse(raw); err == nil && u.IsAbs() && u.User == nil && portableOrigin(u) == origin {
		path := u.EscapedPath()
		if u.Fragment != "" {
			path += "#" + u.EscapedFragment()
		}
		if strings.HasSuffix(raw, path) && !u.ForceQuery && u.RawQuery == "" &&
			(strings.HasPrefix(path, "/p/") || strings.HasPrefix(path, "/api/assets/")) && validDocumentLink(path) {
			return path
		}
	}
	return raw
}

func (a *App) portableAssets(ctx context.Context, owner string, root editorNode, origin string) ([]portableAsset, error) {
	ids := []string{}
	images := map[string]bool{}
	add := func(id string, image bool) error {
		if !validUUID(id) {
			return fail(400, "附件 ID 无效")
		}
		if _, ok := images[id]; !ok {
			if len(ids) >= maxPortableAssets {
				return fail(413, "附件数量超过 500。")
			}
			ids = append(ids, id)
		}
		images[id] = images[id] || image
		return nil
	}
	var count int
	var visit func(editorNode) error
	visit = func(n editorNode) error {
		count++
		if count > 150000 {
			return fail(413, "正文节点过多，无法重新导入。")
		}
		if n.Type == "image" || n.Type == "attachment" {
			if err := add(portableAssetID(n), n.Type == "image"); err != nil {
				return err
			}
		}
		for _, mark := range n.Marks {
			if mark.Type != "link" {
				continue
			}
			raw, _ := mark.Attrs["href"].(string)
			if id, ok := strings.CutPrefix(portableHref(raw, origin), "/api/assets/"); ok {
				if err := add(strings.ToLower(id), false); err != nil {
					return err
				}
			}
		}
		for _, child := range n.Content {
			if err := visit(child); err != nil {
				return err
			}
		}
		return nil
	}
	if err := visit(root); err != nil {
		return nil, err
	}
	entries := make([]portableAsset, 0, len(ids))
	if len(ids) == 0 {
		return entries, nil
	}
	rows, err := a.db.Query(ctx, `SELECT ref.id,a.name,a.mime,a.size,a.sha256
		FROM unnest($1::text[]) WITH ORDINALITY ref(id,ord)
		JOIN assets a ON a.id=ref.id::uuid AND a.owner_id=$2 ORDER BY ref.ord`, ids, owner)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var total int64
	for rows.Next() {
		var e portableAsset
		if err := rows.Scan(&e.ID, &e.Name, &e.MIME, &e.Size, &e.SHA256); err != nil {
			return nil, err
		}
		if !backupHashPattern.MatchString(e.SHA256) || e.Size < 0 {
			return nil, fail(500, "附件信息无效。")
		}
		if e.Size > maxPortableSize-total {
			return nil, fail(413, "图文包超过 128 MiB。")
		}
		total += e.Size
		ext := assetExtension(e.MIME)
		if images[e.ID] && (ext == "bin" || ext == "pdf") {
			return nil, fail(400, "图片类型不支持离线打包。")
		}
		e.Path = "assets/" + e.ID + "." + ext
		entries = append(entries, e)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(entries) != len(ids) {
		return nil, fail(404, "引用的附件不存在或无权读取。")
	}
	return entries, nil
}

func (a *App) preparePortable(ctx context.Context, owner string, m portableManifest, raw []byte) (portablePackage, error) {
	var pkg portablePackage
	// jsonb adds whitespace. Apply the old UTF-8 size limit to the compact JSON.
	var buf bytes.Buffer
	if err := json.Compact(&buf, raw); err != nil {
		return pkg, err
	}
	if buf.Len() > maxPortableDoc {
		return pkg, fail(413, "正文超过 8 MiB。")
	}
	var root editorNode
	if err := json.Unmarshal(buf.Bytes(), &root); err != nil {
		return pkg, err
	}
	entries, err := a.portableAssets(ctx, owner, root, m.Origin)
	if err != nil {
		return pkg, err
	}
	paths := make(map[string]string, len(entries))
	budget := maxPortableSize - buf.Len()
	var dir *os.Root
	if len(entries) > 0 {
		dir, err = os.OpenRoot(a.assetDir)
		if err != nil {
			return pkg, err
		}
		defer dir.Close()
	}
	for _, e := range entries {
		budget -= int(e.Size)
		info, err := dir.Lstat(assetPath("", e.SHA256))
		if err != nil || !info.Mode().IsRegular() || info.Size() != e.Size {
			return pkg, fail(500, "附件缺失或大小异常，无法导出。")
		}
		paths[e.ID] = e.Path
	}
	m.Format, m.Version, m.Assets = "new-level-document", 1, entries
	m.ExternalLinks = []string{}
	r := portableRenderer{left: budget, asset: func(n editorNode) string { return paths[portableAssetID(n)] }}
	r.resolveLinks(root, &m, paths)
	md, html, warnings, err := r.renderPortable(root, m.Title)
	if err != nil {
		return pkg, err
	}
	m.Warnings = append([]string{}, warnings...)
	if len(m.ExternalLinks) > 0 {
		m.Warnings = append(m.Warnings, "包外页面链接需要访问原服务器。")
	}
	sum := sha256.Sum256(buf.Bytes())
	m.DocumentSHA256 = hex.EncodeToString(sum[:])
	manifest, err := json.Marshal(m)
	if err != nil {
		return pkg, err
	}
	if len(manifest) > maxPortableDoc {
		return pkg, fail(413, "清单超过 8 MiB。")
	}
	pkg.files = []portableFile{{"document.json", buf.Bytes()}, {"document.md", md}, {"index.html", html}, {"manifest.json", manifest}}
	pkg.assets = entries
	return pkg, nil
}

// Stored files, ASCII paths, no extra fields, no ZIP64. The size includes the
// local header, data descriptor, directory entry and end of central directory.
func (pkg portablePackage) size() int64 {
	size := int64(22)
	add := func(name string, n int64) { size += int64(30+16+46+2*len(name)) + n }
	for _, file := range pkg.files {
		add(file.name, int64(len(file.data)))
	}
	for _, e := range pkg.assets {
		add(e.Path, e.Size)
	}
	return size
}

func (pkg portablePackage) write(ctx context.Context, dst io.Writer, dir string) error {
	z := zip.NewWriter(dst)
	entry := func(name string) (io.Writer, error) {
		return z.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
	}
	for _, f := range pkg.files {
		w, err := entry(f.name)
		if err != nil {
			return err
		}
		if _, err = w.Write(f.data); err != nil {
			return err
		}
	}
	if len(pkg.assets) == 0 {
		return z.Close()
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	buffer := make([]byte, 64<<10)
	for _, e := range pkg.assets {
		if err := ctx.Err(); err != nil {
			return err
		}
		w, err := entry(e.Path)
		if err != nil {
			return err
		}
		f, err := root.Open(assetPath("", e.SHA256))
		if err != nil {
			return err
		}
		hash := sha256.New()
		n, err := io.CopyBuffer(io.MultiWriter(w, hash), io.LimitReader(f, e.Size+1), buffer)
		closeErr := f.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
		if n != e.Size || hex.EncodeToString(hash.Sum(nil)) != e.SHA256 {
			return errors.New("附件完整性校验失败")
		}
	}
	return z.Close()
}

// Both download formats use the exact immutable version visible at click
// time, and share the same per-process memory/concurrency limit.
func (a *App) exportPage(render func(http.ResponseWriter, *http.Request, portableManifest, []byte) error) handler {
	return func(w http.ResponseWriter, r *http.Request) error {
		if err := checkWorkspace(r, a.db); err != nil {
			return err
		}
		q := r.URL.Query()
		version, err := positiveVersion(q.Get("version"))
		if err != nil {
			return err
		}
		if !validUUID(q.Get("instanceId")) {
			return fail(400, "缺少有效的站点标识")
		}
		// Limit large snapshots in memory independently of saves and backups.
		select {
		case a.exports <- struct{}{}:
			defer func() { <-a.exports }()
		default:
			return fail(429, "正在导出其他文档，请稍后重试。")
		}
		origin, err := a.documentOrigin(r)
		if err != nil {
			return err
		}
		m := portableManifest{PageID: r.PathValue("id"), Origin: origin}
		var raw []byte
		var instance string
		var pending bool
		err = a.db.QueryRow(r.Context(), `SELECT p.title,v.doc,`+instanceField+`,d.pending IS NOT NULL
		FROM pages p JOIN page_versions v ON v.page_id=p.id AND v.version=$3
		LEFT JOIN live_storage d ON d.page_id=p.id AND v.version=p.head_version
		WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL`, m.PageID, ownerID(r), version).Scan(&m.Title, &raw, &instance, &pending)
		if err != nil {
			return pageError(err)
		}
		if instance != q.Get("instanceId") {
			return fail(409, "站点已经变更，请重新加载并核对正文。")
		}
		// An acknowledged edit need not have a new version number yet.
		if pending {
			return fail(409, "实时编辑尚未归档，请从当前编辑窗口导出。")
		}
		return render(w, r, m, raw)
	}
}

func setDownloadHeaders(w http.ResponseWriter, title, extension, kind string, size int64) {
	name := strings.Map(func(c rune) rune {
		if unicode.IsControl(c) || strings.ContainsRune("\\/:*?\"<>|", c) {
			return '_'
		}
		return c
	}, title)
	chars := []rune(name)
	name = string(chars[:min(120, len(chars))])
	w.Header().Set("Content-Type", kind)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name + extension}))
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
}

func (a *App) exportZIP(w http.ResponseWriter, r *http.Request, m portableManifest, raw []byte) error {
	pkg, err := a.preparePortable(r.Context(), ownerID(r), m, raw)
	if err != nil {
		return err
	}
	size := pkg.size()
	if size > maxPortableSize {
		return fail(413, "图文包超过 128 MiB。")
	}
	setDownloadHeaders(w, m.Title, ".zip", "application/zip", size)
	w.Header().Set("X-Accel-Buffering", "no")
	if r.Method == http.MethodHead {
		return nil
	}
	if err := pkg.write(r.Context(), w, a.assetDir); err != nil {
		// Never append a JSON error or finish a partial archive as a success.
		panic(http.ErrAbortHandler)
	}
	return nil
}
