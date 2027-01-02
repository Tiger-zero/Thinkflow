package server

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func postCreation(a *App, c pagesClient, path, key, title string, data []byte) *httptest.ResponseRecorder {
	var body bytes.Buffer
	contentType := "application/json"
	if path == "pages" {
		body.Write(data)
	} else {
		form := multipart.NewWriter(&body)
		if title != "" {
			_ = form.WriteField("title", title)
		}
		part, _ := form.CreateFormFile("file", "示例.zip")
		_, _ = part.Write(data)
		_ = form.Close()
		contentType = form.FormDataContentType()
	}
	req := httptest.NewRequest("POST", "/api/"+path, &body)
	req.Header.Set("Content-Type", contentType)
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	req.AddCookie(c.cookie)
	w := httptest.NewRecorder()
	a.routes(nil).ServeHTTP(w, req)
	return w
}

func createdID(t *testing.T, r *httptest.ResponseRecorder) string {
	t.Helper()
	var reply struct{ ID string }
	if r.Code != http.StatusCreated || json.Unmarshal(r.Body.Bytes(), &reply) != nil || !validUUID(reply.ID) {
		t.Fatalf("create: HTTP %d %s", r.Code, r.Body)
	}
	return reply.ID
}

func TestCreationReplay(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	for _, endpoint := range []string{"assets", "pages", "pages/import"} {
		t.Run(endpoint, func(t *testing.T) {
			data := []byte(`{"title":"示例"}`)
			if endpoint == "pages/import" {
				id := c.create(t, "原文", nil)
				page := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+id, nil, 200))
				data = c.call(t, "GET", "pages/"+id+"/export.zip?version=1&instanceId="+page.InstanceID, nil, 200)
			}
			title := ""
			if endpoint == "pages/import" {
				title = "预览后改名"
			}
			call := func(client pagesClient, key string) *httptest.ResponseRecorder {
				return postCreation(a, client, endpoint, key, title, data)
			}
			first := createdID(t, call(c, "stable"))
			if first != createdID(t, call(c, "stable")) {
				t.Fatal("retry duplicated result")
			}
			if first == createdID(t, call(other, "stable")) || first == createdID(t, call(c, "new")) {
				t.Fatal("shared key across operations or accounts")
			}
			if endpoint == "pages/import" {
				title = "改过标题"
			} else {
				data = []byte(`{"title":"另一份"}`)
			}
			if result := call(c, "stable"); result.Code != 409 {
				t.Fatalf("mismatch: %d %s", result.Code, result.Body)
			}
		})
	}
}

func fixtureBytes(t *testing.T, fixture zipFixture) []byte {
	t.Helper()
	file, _ := fixture.open(t)
	b, err := os.ReadFile(file.Name())
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func assertCreationCounts(t *testing.T, a *App, want [5]int) {
	t.Helper()
	var got [5]int
	err := a.db.QueryRow(t.Context(), `SELECT (SELECT count(*) FROM pages),(SELECT count(*) FROM page_versions),
            (SELECT count(*) FROM assets),(SELECT count(*) FROM version_assets),(SELECT count(*) FROM creation_receipts)`).
		Scan(&got[0], &got[1], &got[2], &got[3], &got[4])
	if err != nil || got != want {
		t.Fatalf("pages/versions/assets/references/receipts: %v want %v, %v", got, want, err)
	}
	entries, err := os.ReadDir(filepath.Join(a.assetDir, ".incoming"))
	if len(entries) > 0 || err != nil && !os.IsNotExist(err) {
		t.Fatalf("unfinished stages: %v %v", entries, err)
	}
}

func TestImportAtomicAndConcurrent(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	fixture := newZipFixture(portableFixture("#b-" + oldBlock))
	data := fixtureBytes(t, fixture)
	path := assetPath(a.assetDir, fixture.manifest.Assets[0].SHA256)
	upload := func() *httptest.ResponseRecorder { return postCreation(a, c, "pages/import", "retry", "手册", data) }
	assertClean := func() {
		t.Helper()
		assertCreationCounts(t, a, [5]int{})
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("orphan file: %v", err)
		}
	}
	bad := newZipFixture(portableFixture())
	bad.manifest.Assets[0].SHA256 = strings.Repeat("0", 64)
	if w := postCreation(a, c, "pages/import", "retry", "手册", fixtureBytes(t, bad)); w.Code != 400 {
		t.Fatal(w.Code, w.Body)
	}
	assertClean()
	// Force PostgreSQL to abort at COMMIT, after all writes and file renames.
	backupSQL(t, a, `CREATE FUNCTION reject_import() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected commit failure'; END; $$;
        CREATE CONSTRAINT TRIGGER reject_import AFTER INSERT ON pages
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_import()`)
	if w := upload(); w.Code != 500 {
		t.Fatal(w.Code, w.Body)
	}
	assertClean()
	backupSQL(t, a, "DROP TRIGGER reject_import ON pages")

	var wg sync.WaitGroup
	var results [2]*httptest.ResponseRecorder
	for i := range results {
		wg.Go(func() { results[i] = upload() })
	}
	wg.Wait()
	id := createdID(t, results[0])
	if other := createdID(t, results[1]); other != id {
		t.Fatalf("concurrent imports created %s and %s", id, other)
	}
	assertCreationCounts(t, a, [5]int{1, 1, 1, 1, 1})
	// A committed operation should replay even when new imports would
	// exceed a subsequently lowered per-file limit.
	limit := a.maxUpload
	a.maxUpload = 1
	if createdID(t, upload()) != id {
		t.Fatal("committed result lost")
	}
	a.maxUpload = limit
	snap := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+id, nil, 200))
	if snap.Title != "手册" || snap.Version != 1 || bytes.Contains(snap.Doc, []byte(oldAsset)) || bytes.Contains(snap.Doc, []byte(oldBlock)) {
		t.Fatal(string(snap.Doc))
	}
	if b, err := os.ReadFile(path); err != nil || !bytes.Equal(b, fixture.files[oldPath]) {
		t.Fatal("missing content", err)
	}
	// An unrelated account can reference identical bytes. A failed import
	// must neither add another row nor remove those shared bytes.
	backupSQL(t, a, `CREATE CONSTRAINT TRIGGER reject_import AFTER INSERT ON pages
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_import()`)
	if w := postCreation(a, newPagesClient(t, a), "pages/import", "retry", "手册", data); w.Code != 500 {
		t.Fatal(w.Code, w.Body)
	}
	assertCreationCounts(t, a, [5]int{1, 1, 1, 1, 1})
	if b, err := os.ReadFile(path); err != nil || !bytes.Equal(b, fixture.files[oldPath]) {
		t.Fatal("shared file removed", err)
	}
}

func TestCreationCopyAndUpload(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	var wg sync.WaitGroup
	var results [6]*httptest.ResponseRecorder
	for i := range results {
		wg.Go(func() { results[i] = postCreation(a, c, "assets", "file", "", []byte("图")) })
	}
	wg.Wait()
	asset := createdID(t, results[0])
	for _, res := range results {
		if createdID(t, res) != asset {
			t.Fatal("concurrent upload duplicated")
		}
	}
	assertCreationCounts(t, a, [5]int{0, 0, 1, 0, 1})
	source := c.create(t, "原文", nil)
	raw := bytes.ReplaceAll(portableFixture("/p/"+source+"#b-"+oldBlock), []byte(oldAsset), []byte(asset))
	data, _ := json.Marshal(M{"title": "未保存草稿", "doc": json.RawMessage(raw), "copyFrom": source})
	copyPage := func(client pagesClient, key string) *httptest.ResponseRecorder {
		return postCreation(a, client, "pages", key, "", data)
	}
	if w := copyPage(other, "retry"); w.Code != 400 {
		t.Fatal("foreign asset accepted", w.Code)
	}
	if w := copyPage(c, ""); w.Code != 400 {
		t.Fatal("missing key accepted", w.Code)
	}
	id := createdID(t, copyPage(c, "retry"))
	if id == source || id != createdID(t, copyPage(c, "retry")) {
		t.Fatal("wrong copy replay")
	}
	data = bytes.ReplaceAll(data, []byte("未保存草稿"), []byte("修改"))
	if w := copyPage(c, "retry"); w.Code != 409 {
		t.Fatal("changed copy accepted", w.Code)
	}
	assertCreationCounts(t, a, [5]int{2, 2, 1, 1, 2})
	snap := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+id, nil, 200))
	if bytes.Contains(snap.Doc, []byte(oldBlock)) || !bytes.Contains(snap.Doc, []byte(asset)) || !bytes.Contains(snap.Doc, []byte("#b-")) {
		t.Fatal(string(snap.Doc))
	}
	original := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+source, nil, 200))
	if original.Version != 1 || bytes.Contains(original.Doc, []byte(asset)) {
		t.Fatal("modified source")
	}
	// Instance rotation must never acknowledge an operation from the old DB.
	backupSQL(t, a, "UPDATE backup_settings SET instance_id=gen_random_uuid()")
	if createdID(t, copyPage(c, "retry")) == id {
		t.Fatal("stale acknowledgement")
	}
}

func TestImportRequestLimits(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	data := fixtureBytes(t, newZipFixture(portableFixture()))
	for _, key := range []string{"", "bad key", strings.Repeat("k", 129)} {
		if w := postCreation(a, c, "pages/import", key, "标题", data); w.Code != 400 {
			t.Fatal(key, w.Code)
		}
	}
	if w := postCreation(a, c, "pages/import", "ok", "", data); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if w := postCreation(a, pagesClient{cookie: &http.Cookie{Name: "none"}}, "pages/import", "ok", "标题", data); w.Code != 401 {
		t.Fatal(w.Code)
	}
	a.maxUpload = 1
	if w := postCreation(a, c, "pages/import", "ok", "标题", data); w.Code != 413 {
		t.Fatal(w.Code)
	}
	if w := postCreation(a, c, "assets", "ok", "", data); w.Code != 413 {
		t.Fatal(w.Code)
	}
	for range cap(a.imports) {
		a.imports <- struct{}{}
	}
	if w := postCreation(a, c, "pages/import", "ok", "标题", data); w.Code != 429 {
		t.Fatal(w.Code)
	}
	assertCreationCounts(t, a, [5]int{})
}

func TestRecoverStageAfterCrash(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	stage, err := a.newStage()
	if err != nil {
		t.Fatal(err)
	}
	var instance string
	ctx := t.Context()
	if err := a.db.QueryRow(ctx, "SELECT instance_id FROM backup_settings").Scan(&instance); err != nil {
		t.Fatal(err)
	}
	var files []stagedAsset
	for _, s := range []string{"committed", "aborted"} {
		f, err := stageAsset(ctx, stage.dir, strings.NewReader(s), "a", "text/plain", 100, nil)
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, f)
	}
	if err := stage.publish(ctx, instance, files); err != nil {
		t.Fatal(err)
	}
	first, second := assetPath(a.assetDir, files[0].SHA256), assetPath(a.assetDir, files[1].SHA256)
	if err := a.recoverStages(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(second); err != nil {
		t.Fatal("swept live stage", err)
	}
	// A separate upload commits one of the hashes before cleanup.
	createdID(t, postCreation(a, c, "assets", "", "", []byte("committed")))
	stage.lock.Close() // simulate process exit without a commit acknowledgement
	if err := a.recoverStages(ctx); err != nil {
		t.Fatal(err)
	}
	assertCreationCounts(t, a, [5]int{0, 0, 1, 0, 0})
	if _, err := os.Stat(second); !os.IsNotExist(err) {
		t.Fatal("orphan", err)
	}
	if b, err := os.ReadFile(first); err != nil || string(b) != "committed" {
		t.Fatal("removed referenced file", err)
	}
}

func TestRecoverStagesIgnoresUnownedDirectories(t *testing.T) {
	a := testApp(t)
	for _, name := range []string{"write-notes", "write-" + oldPage} {
		dir := filepath.Join(a.assetDir, ".incoming", name)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		file := filepath.Join(dir, "keep")
		if err := os.WriteFile(file, []byte("keep"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := a.recoverStages(t.Context()); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(file); err != nil {
			t.Fatal(err)
		}
	}
}

// The main branch has its own page_actions protocol. Do not let HTTP
// idempotency keys bypass its preview or workspace checks during an upgrade.
func TestDraftCreationAcrossUpgrade(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	scope := parsePageResult[pageSettings](t, c.call(t, "GET", "page-settings", nil, 200))
	source := c.create(t, "来源", nil)
	copyPage := func(workspace string, extra M) *httptest.ResponseRecorder {
		t.Helper()
		data := M{"title": "副本", "copyFrom": source, "doc": json.RawMessage(defaultDoc)}
		for k, v := range extra {
			data[k] = v
		}
		body, err := json.Marshal(data)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest("POST", "/api/pages", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", "draft-copy")
		req.Header.Set("X-Thinkflow-Workspace", workspace)
		req.AddCookie(c.cookie)
		w := httptest.NewRecorder()
		c.mux.ServeHTTP(w, req)
		return w
	}
	ws := scope.UserID + "/" + scope.InstanceID
	for _, extra := range []M{{"key": source}, {"preview": M{"id": source, "version": 1}}, {"sourcePageId": source}} {
		if w := copyPage(ws, extra); w.Code != 400 {
			t.Fatal("mixed creation protocols accepted", w.Code)
		}
	}
	if w := copyPage(scope.UserID+"/"+source, nil); w.Code != 409 {
		t.Fatal("stale workspace accepted", w.Code)
	}
	id := createdID(t, copyPage(ws, nil))
	if w := copyPage(source+"/"+scope.InstanceID, nil); w.Code != 409 {
		t.Fatal("replayed draft into a different account", w.Code)
	}
	if replay := createdID(t, copyPage(ws, nil)); replay != id {
		t.Fatal("duplicate draft")
	}
	assertCreationCounts(t, a, [5]int{2, 2, 0, 0, 1})
}

// The upload branch first shipped this table as 002, before daily pages
// were added on main. A second migration name must not replace its receipts.
func TestAssetReceiptMigration(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	upload := func() string {
		return createdID(t, postCreation(a, c, "assets", "before-upgrade", "", []byte("原件")))
	}
	before := upload()
	backupSQL(t, a, `UPDATE schema_migrations SET name='002_creation_receipts.sql' WHERE name='023_creation_receipts.sql'`)
	if err := a.migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	if upload() != before {
		t.Fatal("lost upload receipt after migration")
	}
	assertCreationCounts(t, a, [5]int{0, 0, 1, 0, 1})
}
