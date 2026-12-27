package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type namedClient struct {
	pagesClient
	account
	instance string
}

func shareUser(t *testing.T, a *App) namedClient {
	t.Helper()
	c := newPagesClient(t, a)
	c.mux = http.NewServeMux()
	c.mux.Handle("/", a.routes(nil))
	me := parsePageResult[account](t, c.call(t, "GET", "me", nil, 200))
	settings := parsePageResult[pageSettings](t, c.call(t, "GET", "page-settings", nil, 200))
	return namedClient{c, me, settings.InstanceID}
}
func (c namedClient) scoped(values M) M {
	values["baseUserId"] = c.ID
	values["baseInstanceId"] = c.instance
	return values
}
func (c namedClient) enable(t *testing.T, enabled bool) {
	t.Helper()
	c.call(t, "PUT", "sharing", c.scoped(M{"enabled": enabled, "confirm": true}), 204)
}
func (c namedClient) grant(t *testing.T, page string, reader namedClient) string {
	t.Helper()
	out := parsePageResult[M](t, c.call(t, "POST", "pages/"+page+"/shares", c.scoped(M{"username": reader.Username, "hours": 24}), 201))
	if out["username"] != reader.Username || out["expiresAt"] == nil {
		t.Fatal(out)
	}
	return out["id"].(string)
}

func TestSharingAuthority(t *testing.T) {
	a := testApp(t)
	owner, reader, other := shareUser(t, a), shareUser(t, a), shareUser(t, a)
	parent := owner.create(t, "private parent", nil)
	page := owner.create(t, "shared", parent)
	child := owner.create(t, "private child", page)
	route := "pages/" + page + "/shares"
	grant := func() M { return owner.scoped(M{"username": reader.Username, "hours": 24}) }
	if parsePageResult[M](t, owner.call(t, "GET", "sharing", nil, 200))["enabled"] != false {
		t.Fatal("sharing must default off")
	}
	owner.call(t, "POST", route, grant(), 403)
	owner.call(t, "PUT", "sharing", M{"enabled": true}, 400)
	wrong := owner.scoped(M{"enabled": true})
	wrong["baseInstanceId"] = uuid.NewString()
	owner.call(t, "PUT", "sharing", wrong, 409)
	owner.enable(t, true)
	other.enable(t, true)
	other.call(t, "POST", route, other.scoped(M{"username": reader.Username, "hours": 1}), 404)
	other.call(t, "GET", "sharing?pageId="+page, nil, 404)
	for _, hours := range []int{-1, 0, 721} {
		owner.call(t, "POST", route, owner.scoped(M{"username": reader.Username, "hours": hours}), 400)
	}
	owner.call(t, "POST", route, owner.scoped(M{"username": owner.Username, "hours": 1}), 400)
	owner.call(t, "POST", route, owner.scoped(M{"username": "missing", "hours": 1}), 404)
	id := owner.grant(t, page, reader)
	path := "shared/" + id
	owner.call(t, "POST", route, grant(), 409)
	other.call(t, "GET", path, nil, 404)
	owner.call(t, "GET", path, nil, 404)
	other.call(t, "DELETE", "sharing/"+id, other.scoped(M{}), 404)
	res := reader.request("GET", path, nil)
	if res.Code != 200 || !strings.Contains(res.Header().Get("Cache-Control"), "no-store") {
		t.Fatal(res.Code, res.Header())
	}
	doc := parsePageResult[M](t, res.Body.Bytes())
	if doc["title"] != "shared" || doc["username"] != reader.Username || doc["expiresAt"] == nil || doc["version"] != float64(1) || doc["doc"] == nil || doc["revision"] == nil || len(doc) != 6 {
		t.Fatal(doc)
	}
	if h := reader.request("HEAD", path, nil); h.Code != 200 || h.Header().Get("X-Share-Version") != "1" || h.Header().Get("X-Share-Revision") != doc["revision"] || h.Body.Len() != 0 {
		t.Fatal(h.Code, h.Header())
	}
	owner.call(t, "PATCH", "pages/"+page, M{"title": "改名后"}, 200)
	if reader.request("HEAD", path, nil).Header().Get("X-Share-Revision") == doc["revision"] {
		t.Fatal("renaming without editing must invalidate the reader view")
	}
	if string(reader.call(t, "GET", "pages", nil, 200)) != "[]" {
		t.Fatal("leaked page tree")
	}
	for _, pid := range []string{parent, page, child} {
		reader.call(t, "GET", "pages/"+pid, nil, 404)
	}
	reader.call(t, "GET", "pages/"+page+"/history/1", nil, 404)
	if string(reader.call(t, "GET", "pages/"+page+"/history", nil, 200)) != "[]" {
		t.Fatal("leaked history")
	}
	links := parsePageResult[M](t, reader.call(t, "GET", "pages/"+page+"/backlinks", nil, 200))
	if len(links["hits"].([]any)) != 0 || links["more"] != false {
		t.Fatal("leaked backlinks")
	}
	reader.call(t, "PATCH", "pages/"+page, M{"title": "oops"}, 404)
	reader.call(t, "DELETE", "pages/"+page, nil, 404)
	reader.call(t, "PUT", "pages/"+page+"/content", M{"doc": json.RawMessage(defaultDoc), "key": "x", "baseVersion": 1, "baseInstanceId": owner.instance}, 404)
	reader.call(t, "POST", "pages/"+page+"/history/1/restore", M{"key": "restore", "baseVersion": 1, "baseInstanceId": owner.instance}, 404)
	reader.call(t, "POST", path, nil, 405)
	state := parsePageResult[M](t, owner.call(t, "GET", "sharing?pageId="+page, nil, 200))
	if state["activeCount"] != float64(1) || state["shares"].([]any)[0].(M)["lastAccessAt"] == nil {
		t.Fatal(state)
	}
	owner.call(t, "DELETE", "sharing/"+id, owner.scoped(M{}), 204)
	reader.call(t, "GET", path, nil, 404)
	reader.call(t, "HEAD", path, nil, 404)
	var events string
	if err := a.db.QueryRow(t.Context(), "SELECT string_agg(action,',' ORDER BY id) FROM share_events WHERE share_id=$1", id).Scan(&events); err != nil || events != "grant,read,revoke" {
		t.Fatal(events, err)
	}
}

func TestSharingLifecycle(t *testing.T) {
	a := testApp(t)
	owner, reader := shareUser(t, a), shareUser(t, a)
	root := owner.create(t, "root", nil)
	page := owner.create(t, "page", root)
	owner.enable(t, true)
	old := owner.grant(t, page, reader)
	backupSQL(t, a, "UPDATE page_shares SET expires_at=now()-interval '1 minute' WHERE id=$1", old)
	reader.call(t, "GET", "shared/"+old, nil, 404)
	active := owner.grant(t, page, reader)
	owner.call(t, "DELETE", "pages/"+root, nil, 200)
	reader.call(t, "GET", "shared/"+active, nil, 404)
	owner.call(t, "POST", "pages/"+root+"/restore", nil, 200)
	reader.call(t, "GET", "shared/"+active, nil, 404)
	first, second := owner.grant(t, page, reader), owner.grant(t, root, reader)
	owner.call(t, "PUT", "sharing", owner.scoped(M{"enabled": false}), 400)
	reader.call(t, "GET", "shared/"+first, nil, 200)
	owner.enable(t, false)
	reader.call(t, "GET", "shared/"+second, nil, 404)
	owner.enable(t, true)
	for _, id := range []string{first, second} {
		reader.call(t, "GET", "shared/"+id, nil, 404)
	}
	var wg sync.WaitGroup
	codes := make(chan int, 2)
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes <- owner.request("POST", "pages/"+page+"/shares", owner.scoped(M{"username": reader.Username, "hours": 1})).Code
		}()
	}
	wg.Wait()
	c1, c2 := <-codes, <-codes
	if (c1 != 201 || c2 != 409) && (c1 != 409 || c2 != 201) {
		t.Fatal("concurrent duplicate grants", c1, c2)
	}
}

func TestSharingAttachmentScope(t *testing.T) {
	a := testApp(t)
	owner, reader, other := shareUser(t, a), shareUser(t, a), shareUser(t, a)
	asset := func(n int) string {
		sha := fmt.Sprintf("%064x", n)
		p := assetPath(a.assetDir, sha)
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("image"), 0600); err != nil {
			t.Fatal(err)
		}
		id := uuid.NewString()
		backupSQL(t, a, "INSERT INTO assets(id,owner_id,name,mime,size,sha256) VALUES($1,$2,'图.png','image/png',5,$3)", id, owner.ID, sha)
		return id
	}
	allowed, private := asset(1), asset(2)
	doc := M{"type": "doc", "content": []M{{"type": "image", "attrs": M{"id": uuid.NewString(), "assetId": allowed, "src": "/api/assets/" + allowed}}}}
	page := parsePageResult[pageSnapshot](t, owner.call(t, "POST", "pages", M{"title": "image", "doc": doc}, 201))
	owner.enable(t, true)
	id := owner.grant(t, page.ID, reader)
	path := "shared/" + id + "/assets/"
	reader.call(t, "GET", "assets/"+allowed, nil, 404)
	other.call(t, "GET", path+allowed, nil, 404)
	reader.call(t, "GET", path+private, nil, 404)
	res := reader.request("GET", path+allowed, nil)
	if res.Code != 200 || res.Body.String() != "image" || res.Header().Get("Content-Type") != "image/png" || !strings.Contains(res.Header().Get("Cache-Control"), "no-store") {
		t.Fatal(res.Code, res.Header())
	}
	reader.call(t, "HEAD", path+allowed, nil, 200)
	owner.call(t, "PUT", "pages/"+page.ID+"/content", M{"key": "edit", "baseVersion": 1, "baseInstanceId": owner.instance, "doc": json.RawMessage(defaultDoc)}, 200)
	reader.call(t, "GET", path+allowed, nil, 404)
	reader.call(t, "HEAD", path+allowed, nil, 404)
	latest := parsePageResult[M](t, reader.call(t, "GET", "shared/"+id, nil, 200))
	if latest["version"] != float64(2) {
		t.Fatal(latest)
	}
	owner.call(t, "POST", "pages/"+page.ID+"/history/1/restore", M{"key": "restore", "baseVersion": 2, "baseInstanceId": owner.instance}, 200)
	reader.call(t, "GET", path+allowed, nil, 200)
	owner.enable(t, false)
	reader.call(t, "GET", path+allowed, nil, 404)
}

func TestShareReadDuringBackup(t *testing.T) {
	a := testApp(t)
	owner, reader := shareUser(t, a), shareUser(t, a)
	owner.enable(t, true)
	path := "shared/" + owner.grant(t, owner.create(t, "manual", nil), reader)
	err := a.backupSession(t.Context(), true, func(_ *pgx.Conn) error {
		done := make(chan int, 1)
		go func() { done <- reader.request("GET", path, nil).Code }()
		select {
		case code := <-done:
			if code != 200 {
				return fmt.Errorf("read during backup returned %d", code)
			}
		case <-time.After(2 * time.Second):
			return fmt.Errorf("reader queued behind backup")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestShareDisableIsAccountScoped(t *testing.T) {
	a := testApp(t)
	owner, other, reader := shareUser(t, a), shareUser(t, a), shareUser(t, a)
	owner.enable(t, true)
	other.enable(t, true)
	keep := other.grant(t, other.create(t, "unrelated", nil), reader)
	page := owner.create(t, "concurrent", nil)
	// Regardless of who acquires the account lock first, the disabled account
	// must finish without a reusable grant. Another author's grants must survive.
	submitted := make(chan int, 1)
	go func() {
		submitted <- owner.request("POST", "pages/"+page+"/shares", owner.scoped(M{"username": reader.Username, "hours": 24})).Code
	}()
	owner.enable(t, false)
	if code := <-submitted; code != 201 && code != 403 {
		t.Fatal(code)
	}
	owner.enable(t, true)
	status := parsePageResult[M](t, owner.call(t, "GET", "sharing", nil, 200))
	if status["activeCount"] != float64(0) {
		t.Fatal("grant survived disabling", status)
	}
	reader.call(t, "GET", "shared/"+keep, nil, 200)
}

func TestShareAuditAtomicity(t *testing.T) {
	a := testApp(t)
	owner, reader := shareUser(t, a), shareUser(t, a)
	owner.enable(t, true)
	page := owner.create(t, "private document", nil)
	// Simulate an audit sink rejecting new events. Neither a grant nor the
	// protected response may be released without its corresponding event.
	backupSQL(t, a, "ALTER TABLE share_events ADD CONSTRAINT block_events CHECK(false) NOT VALID")
	owner.call(t, "POST", "pages/"+page+"/shares", owner.scoped(M{"username": reader.Username, "hours": 24}), 500)
	backupSQL(t, a, "ALTER TABLE share_events DROP CONSTRAINT block_events")
	id := owner.grant(t, page, reader)
	backupSQL(t, a, "ALTER TABLE share_events ADD CONSTRAINT block_events CHECK(false) NOT VALID")
	if body := reader.call(t, "GET", "shared/"+id, nil, 500); strings.Contains(string(body), "private document") {
		t.Fatal("released content despite failed access audit")
	}
	backupSQL(t, a, "ALTER TABLE share_events DROP CONSTRAINT block_events")
	owner.call(t, "DELETE", "sharing/"+id, owner.scoped(M{}), 204)
	reader.call(t, "GET", "shared/"+id, nil, 404)
}

// A named reader sees committed live changes between history checkpoints.
// Revoking this grant must neither rotate the anonymous link nor evict editors.
func TestNamedReadDuringCollaboration(t *testing.T) {
	a, _, node, evicted := liveApp(t)
	owner, reader := shareUser(t, a), shareUser(t, a)
	owner.enable(t, true)
	asset := uuid.NewString()
	backupSQL(t, a, "INSERT INTO assets(id,owner_id,name,mime,size,sha256) VALUES($1,$2,'note.txt','text/plain',1,repeat('a',64))", asset, owner.ID)
	doc := M{"type": "doc", "content": []M{{"type": "attachment", "attrs": M{"id": uuid.NewString(), "assetId": asset, "name": "note.txt"}}}}
	page := parsePageResult[pageSnapshot](t, owner.call(t, "POST", "pages", M{"title": "live", "doc": doc}, 201))
	link := shareClient{api: node.api, token: grantLink(t, owner.pagesClient, page.ID, "write")}
	guest := node.connect(t, link.call(t, "POST", "share/live", nil, 200))
	id := owner.grant(t, page.ID, reader)
	path := "shared/" + id
	old := reader.request("HEAD", path, nil).Header().Get("X-Share-Revision")
	reader.call(t, "POST", "pages/"+page.ID+"/live", nil, 404)
	node.call(t, "POST", "live/internal", guest.action("commit", 0, liveDoc("change one")), 200)
	first := parsePageResult[M](t, reader.call(t, "GET", path, nil, 200))
	if first["version"] != float64(1) || first["revision"] == old || !strings.Contains(fmt.Sprint(first["doc"]), "change one") {
		t.Fatal("reader missed live edit before checkpoint")
	}
	reader.call(t, "GET", path+"/assets/"+asset, nil, 404)
	node.call(t, "POST", "live/internal", guest.action("commit", 1, liveDoc("change two")), 200)
	if head := reader.request("HEAD", path, nil); head.Code != 200 || head.Header().Get("X-Share-Revision") == first["revision"] {
		t.Fatal("unchanged checkpoint version hid newer live sequence")
	}
	owner.call(t, "DELETE", "sharing/"+id, owner.scoped(M{}), 204)
	reader.call(t, "GET", path, nil, 404)
	node.call(t, "POST", "live/internal", guest.action("commit", 2, liveDoc("change three")), 200)
	if len(evicted) != 0 || !strings.Contains(string(link.call(t, "GET", "share", nil, 200)), "change three") {
		t.Fatal("named revocation affected the independent live room")
	}
}
