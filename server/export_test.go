package server

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

func addExportAsset(t *testing.T, a *App, c pagesClient, data []byte) (string, string) {
	t.Helper()
	hash := fmt.Sprintf("%x", sha256.Sum256(data))
	path := assetPath(a.assetDir, hash)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	var id string
	err := a.db.QueryRow(t.Context(), `INSERT INTO assets(owner_id,name,mime,size,sha256)
		SELECT user_id,'配图.png','image/png',$1,$2 FROM auth_sessions WHERE token_hash=$3 RETURNING id`,
		len(data), hash, sessionDigest(c.cookie.Value)).Scan(&id)
	if err != nil {
		t.Fatal(err)
	}
	return id, path
}

func TestExportSnapshot(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	png := bytes.Repeat([]byte("image"), 15000)
	id, path := addExportAsset(t, a, c, png)
	linked, _ := addExportAsset(t, a, c, []byte("linked"))
	s := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "手册/安装 @=+"}, 201))
	head := uuid.NewString()
	link := func(href string) M {
		return M{"type": "text", "text": "查看", "marks": []M{{"type": "link", "attrs": M{"href": href}}}}
	}
	foreign := "/p/" + uuid.NewString()
	doc := M{"type": "doc", "content": []M{
		{"type": "heading", "attrs": M{"id": head, "level": 2}, "content": []M{{"type": "text", "text": "<&> 安装步骤"}}},
		{"type": "image", "attrs": M{"src": "/api/assets/" + id, "assetId": id}},
		{"type": "attachment", "attrs": M{"assetId": id}},
		{"type": "paragraph", "content": []M{link("http://example.com/p/" + s.ID + "#b-" + head), link(foreign), link("http://EXAMPLE.COM:80/api/assets/" + linked)}},
	}}
	save := func(v int, d any) {
		c.call(t, "PUT", "pages/"+s.ID+"/content", M{"key": uuid.NewString(), "baseInstanceId": s.InstanceID, "baseVersion": v, "doc": d}, 200)
	}
	save(1, doc)
	save(2, json.RawMessage(defaultDoc))
	base := "/api/pages/" + s.ID + "/export.zip"
	target := base + "?version=2&instanceId=" + s.InstanceID
	serve := func(client pagesClient, uri string, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest("GET", uri, nil)
		if client.cookie != nil {
			r.AddCookie(client.cookie)
		}
		w := httptest.NewRecorder()
		a.routes(nil).ServeHTTP(w, r)
		if w.Code != status || status != 200 && w.Header().Get("Content-Disposition") != "" {
			t.Fatalf("status=%d, expected %d for %s", w.Code, status, uri)
		}
		return w
	}
	w := serve(c, target, 200)
	kind, params, err := mime.ParseMediaType(w.Header().Get("Content-Disposition"))
	if err != nil || kind != "attachment" || params["filename"] != "手册_安装 @=+.zip" || w.Header().Get("Content-Type") != "application/zip" || !strings.Contains(w.Header().Get("Cache-Control"), "no-store") || w.Header().Get("Content-Length") != strconv.Itoa(w.Body.Len()) {
		t.Fatal(w.Header(), err)
	}
	z, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	files := map[string][]byte{}
	for _, f := range z.File {
		if f.Method != zip.Store || files[f.Name] != nil {
			t.Fatal(f.Name)
		}
		data, err := io.ReadAll(mustOpenExportFile(t, f))
		if err != nil {
			t.Fatal(err)
		}
		files[f.Name] = data
	}
	if len(files) != 6 || !bytes.Equal(files["assets/"+id+".png"], png) || string(files["assets/"+linked+".png"]) != "linked" {
		t.Fatal("missing or duplicate attachments")
	}
	var m struct {
		Format, Title, Origin, PageId, DocumentSHA256 string
		Version                                       int
		Assets                                        []struct {
			Path, Name, SHA256 string
			Size               int
		}
		ExternalLinks, Warnings []string
	}
	if err := json.Unmarshal(files["manifest.json"], &m); err != nil {
		t.Fatal(err)
	}
	if m.Format != "new-level-document" || m.Version != 1 || m.PageId != s.ID || m.Title != "手册/安装 @=+" || m.Origin != "http://example.com" || len(m.Assets) != 2 || len(m.ExternalLinks) != 1 || m.ExternalLinks[0] != foreign || len(m.Warnings) != 1 {
		t.Fatal(m)
	}
	if fmt.Sprintf("%x", sha256.Sum256(files["document.json"])) != m.DocumentSHA256 || !bytes.Contains(files["document.json"], []byte("安装步骤")) {
		t.Fatal("wrong snapshot or hash")
	}
	for _, e := range m.Assets {
		if e.Name != "配图.png" || len(files[e.Path]) != e.Size || fmt.Sprintf("%x", sha256.Sum256(files[e.Path])) != e.SHA256 {
			t.Fatal(e)
		}
	}
	for _, name := range []string{"document.md", "index.html"} {
		for _, want := range []string{"#b-" + head, "http://example.com" + foreign, "assets/" + id + ".png", "assets/" + linked + ".png"} {
			if !bytes.Contains(files[name], []byte(want)) {
				t.Errorf("%s lacks %s", name, want)
			}
		}
	}
	serve(pagesClient{}, target, http.StatusUnauthorized)
	serve(other, target, 404)
	serve(c, base, 400)
	serve(c, base+"?version=2&instanceId="+uuid.NewString(), 409)
	serve(c, base+"?version=4&instanceId="+s.InstanceID, 404)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	serve(c, target, 500)
	// The archive exceeds the cap even though the attachments alone fit.
	// A sparse file keeps this check independent of physical disk space.
	const almostFull = (128 << 20) - 256
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, almostFull); err != nil {
		t.Fatal(err)
	}
	if _, err := a.db.Exec(t.Context(), "UPDATE assets SET size=$1 WHERE id=$2", almostFull, id); err != nil {
		t.Fatal(err)
	}
	serve(c, target, 413)
	c.call(t, "DELETE", "pages/"+s.ID, nil, 200)
	serve(c, target, 404)
}

func mustOpenExportFile(t *testing.T, f *zip.File) io.Reader {
	t.Helper()
	r, err := f.Open()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	return r
}

func TestExportChecksAbsoluteAttachmentOwner(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	foreign, _ := addExportAsset(t, a, newPagesClient(t, a), []byte("private"))
	doc := M{"type": "doc", "content": []M{{"type": "paragraph", "content": []M{{"type": "text", "text": "link", "marks": []M{{"type": "link", "attrs": M{"href": "http://example.com/api/assets/" + foreign}}}}}}}}
	s := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "权限", "doc": doc}, 201))
	c.call(t, "GET", "pages/"+s.ID+"/export.zip?version=1&instanceId="+s.InstanceID, nil, 404)
}

func TestExportURLs(t *testing.T) {
	id := uuid.NewString()
	path := "/api/assets/" + id
	for _, tc := range []struct{ href, want string }{
		{"https://Nas.Example:443" + path, path},
		{"https://Nas.Example:443" + path + "?download=yes", "https://Nas.Example:443" + path + "?download=yes"},
		{"https://user@nas.example" + path, "https://user@nas.example" + path},
		{"https://nas.example:8443" + path, "https://nas.example:8443" + path},
		{"http://nas.example" + path, "http://nas.example" + path},
		{"javascript:bad", ""},
		{"https://nas.example/p/" + id + "#b-" + id, "/p/" + id + "#b-" + id},
	} {
		if got := portableHref(tc.href, "https://nas.example"); got != tc.want {
			t.Errorf("got %q want %q", got, tc.want)
		}
	}
}

func TestExportLimits(t *testing.T) {
	// Reject invalid budgets before reading any attachment data.
	root := editorNode{Type: "doc"}
	for i := 0; i < 501; i++ {
		root.Content = append(root.Content, editorNode{Type: "attachment", Attrs: M{"assetId": uuid.NewString()}})
	}
	a := &App{}
	if _, err := a.portableAssets(t.Context(), "", root, ""); !isExportTooLarge(err) {
		t.Fatalf("501 attachments: %v", err)
	}
	raw := []byte(`{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"` + strings.Repeat("a", 8<<20) + `"}]}]}`)
	if _, err := a.preparePortable(t.Context(), "", portableManifest{}, raw); !isExportTooLarge(err) {
		t.Fatalf("oversized document: %v", err)
	}
}

func isExportTooLarge(err error) bool {
	var e *apiError
	return errors.As(err, &e) && e.status == http.StatusRequestEntityTooLarge
}

type exportSink func([]byte) (int, error)

func (f exportSink) Write(p []byte) (int, error) { return f(p) }

func TestExportStreamsAndDetectsCorruption(t *testing.T) {
	dir := t.TempDir()
	data := bytes.Repeat([]byte("x"), 2<<20)
	hash := fmt.Sprintf("%x", sha256.Sum256(data))
	path := assetPath(dir, hash)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	pkg := portablePackage{assets: []portableAsset{{Path: "assets/file.bin", Size: int64(len(data)), SHA256: hash}}}
	// Change an unread byte only after the first write. Prebuffering the asset
	// would hide the change and incorrectly complete the download.
	written := 0
	dst := exportSink(func(p []byte) (int, error) {
		if written == 0 {
			f, err := os.OpenFile(path, os.O_WRONLY, 0)
			if err != nil {
				t.Fatal(err)
			}
			_, err = f.WriteAt([]byte("y"), int64(len(data)-1))
			if err != nil {
				t.Fatal(err)
			}
			if err = f.Close(); err != nil {
				t.Fatal(err)
			}
		}
		written += len(p)
		return len(p), nil
	})
	if err := pkg.write(t.Context(), dst, dir); err == nil || written == 0 || int64(written) >= pkg.size() {
		t.Fatalf("incomplete stream: %d / %d, %v", written, pkg.size(), err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := pkg.write(ctx, io.Discard, dir); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled: %v", err)
	}
}

type pausedDownload struct {
	*httptest.ResponseRecorder
	ready  chan struct{}
	resume chan struct{}
}

func (p *pausedDownload) Write(b []byte) (int, error) {
	if p.ready != nil {
		close(p.ready)
		p.ready = nil
		<-p.resume
	}
	return p.ResponseRecorder.Write(b)
}

func TestConcurrentExportsLeaveRoomForEditing(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	s := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "导出并发"}, 201))
	target := "pages/" + s.ID + "/export.zip?version=1&instanceId=" + s.InstanceID
	resume := make(chan struct{})
	var group sync.WaitGroup
	defer func() { close(resume); group.Wait() }()
	for range 2 {
		ready := make(chan struct{})
		group.Go(func() {
			w := &pausedDownload{httptest.NewRecorder(), ready, resume}
			r := httptest.NewRequest("GET", "/api/"+target, nil)
			r.AddCookie(c.cookie)
			c.mux.ServeHTTP(w, r)
		})
		select {
		case <-ready:
		case <-time.After(5 * time.Second):
			t.Fatal("download never started")
		}
	}
	c.call(t, "GET", "pages/"+s.ID, nil, 200)
	c.call(t, "GET", target, nil, 429)
}

func TestExportRejectsStaleScopeAndPendingRoom(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	page := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "协作中的手册"}, 201))
	api := a.routes(nil)
	get := func(ext string, stale bool) {
		t.Helper()
		req := httptest.NewRequest("GET", "/api/pages/"+page.ID+"/export."+ext+"?version=1&instanceId="+page.InstanceID, nil)
		req.AddCookie(c.cookie)
		if stale {
			req.Header.Set("X-Thinkflow-Workspace", "another/"+page.InstanceID)
		}
		w := httptest.NewRecorder()
		api.ServeHTTP(w, req)
		if w.Code != 409 || w.Header().Get("Content-Disposition") != "" {
			t.Fatalf("exported stale %s version: %d", ext, w.Code)
		}
	}
	get("md", true)
	backupSQL(t, a, "INSERT INTO live_storage(page_id,pending) VALUES($1,$2)", page.ID, liveDoc("尚未归档"))
	get("md", false)
	get("zip", false)
}
