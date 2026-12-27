package server

import (
	"encoding/json"
	"maps"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Issue two independent requests against the same account, as two tabs would.
func (c pagesClient) createTogether(t *testing.T, path string, first, second M, existing int) string {
	t.Helper()
	var wg sync.WaitGroup
	var result [2]*httptest.ResponseRecorder
	for i, body := range []M{first, second} {
		wg.Go(func() { result[i] = c.request("POST", path, body) })
	}
	wg.Wait()
	if result[0].Code != 201 {
		result[0], result[1] = result[1], result[0]
	}
	a, b := result[0], result[1]
	if a.Code != 201 || b.Code != existing {
		t.Fatalf("concurrent creation: HTTP %d %s / %d %s", a.Code, a.Body, b.Code, b.Body)
	}
	x, y := parsePageResult[pageSnapshot](t, a.Body.Bytes()), parsePageResult[pageSnapshot](t, b.Body.Bytes())
	if x.ID == "" || x.ID != y.ID || x.InstanceID != first["baseInstanceId"] || y.InstanceID != x.InstanceID || x.Version != 1 || y.Version != 1 {
		t.Fatalf("inconsistent result: %s / %s", a.Body, b.Body)
	}
	return x.ID
}

func TestPageCreationReplay(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	parent := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "父页"}, 201))
	// Missing block IDs are assigned only once, after comparing the original input.
	request := M{"title": "子页", "parentId": parent.ID, "doc": json.RawMessage(defaultDoc), "baseInstanceId": parent.InstanceID, "key": "create"}
	id := c.createTogether(t, "pages", request, request, 201)
	page := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+id, nil, 200))
	if page.ParentID == nil || *page.ParentID != parent.ID || !strings.Contains(string(page.Doc), `"id"`) {
		t.Fatal(page)
	}
	for field, val := range (M{"parentId": nil, "doc": nil, "title": "其他标题", "baseUserId": uuid.NewString(), "baseInstanceId": uuid.NewString()}) {
		bad := maps.Clone(request)
		bad[field] = val
		status := 400
		if strings.HasPrefix(field, "base") {
			status = 409
		}
		c.call(t, "POST", "pages", bad, status)
	}
	for _, bad := range []M{{"key": "x"}, {"baseInstanceId": parent.InstanceID}, {"baseInstanceId": parent.InstanceID, "key": strings.Repeat("x", 129)}} {
		bad["title"] = "无效"
		c.call(t, "POST", "pages", bad, 400)
	}
	independent := maps.Clone(request)
	delete(independent, "parentId")
	other.call(t, "POST", "pages", independent, 201)
	c.call(t, "DELETE", "pages/"+parent.ID, nil, 200)
	c.call(t, "POST", "pages", request, 409)
	retry := maps.Clone(request)
	retry["key"] = "new"
	c.call(t, "POST", "pages", retry, 400)
	c.call(t, "POST", "pages/"+parent.ID+"/restore", nil, 200)
	if replay := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", request, 201)); replay.ID != id {
		t.Fatal(replay)
	}
	// Fail the last insert, after the new page, body and indexes exist in
	// the transaction. Retrying must create exactly one copy, not an orphan.
	backupSQL(t, a, "ALTER TABLE page_create_requests ADD CONSTRAINT test_stop CHECK (request_key <> 'new')")
	c.call(t, "POST", "pages", retry, 500)
	backupSQL(t, a, "ALTER TABLE page_create_requests DROP CONSTRAINT test_stop")
	c.call(t, "POST", "pages", retry, 201)
	if pages := parsePageResult[[]pageMeta](t, c.call(t, "GET", "pages", nil, 200)); len(pages) != 3 {
		t.Fatal(pages)
	}

	t.Run("restore separates request keys by site", func(t *testing.T) {
		_, restored := restorePageFixture(t, a, id)
		restored.call(t, "POST", "pages", request, 409)
		current := parsePageResult[pageSnapshot](t, restored.call(t, "GET", "pages/"+id, nil, 200))
		next := maps.Clone(request)
		next["baseInstanceId"] = current.InstanceID
		if got := parsePageResult[pageSnapshot](t, restored.call(t, "POST", "pages", next, 201)); got.ID == id {
			t.Fatal("stale receipt", got)
		}
	})
}

func TestTemplateSourceChecks(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	source := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "模板"}, 201))
	path := "pages/" + source.ID
	mark := M{"isTemplate": true, "baseInstanceId": source.InstanceID}
	other.call(t, "PATCH", path, mark, 404)
	c.call(t, "PATCH", path, M{"isTemplate": true, "baseInstanceId": uuid.NewString()}, 409)
	c.call(t, "PATCH", path, mark, 200)
	c.call(t, "PATCH", path, M{"title": "个人模板"}, 200)
	if meta := parsePageResult[M](t, c.call(t, "GET", path, nil, 200)); meta["isTemplate"] != true || meta["version"] != float64(1) {
		t.Fatal(meta)
	}
	if tree := parsePageResult[[]M](t, c.call(t, "GET", "pages", nil, 200)); len(tree) != 1 || tree[0]["isTemplate"] != true {
		t.Fatal(tree)
	}
	body := M{"title": "应用模板", "key": "use", "baseInstanceId": source.InstanceID, "sourcePageId": source.ID, "sourceVersion": 1, "fromTemplate": true}
	c.call(t, "POST", "pages", body, 400) // Never fall back to a blank page.
	body["doc"] = json.RawMessage(defaultDoc)
	other.call(t, "POST", "pages", body, 404)
	created := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", body, 201))
	c.call(t, "PUT", path+"/content", M{"baseVersion": 1, "baseInstanceId": source.InstanceID, "key": "edit", "doc": json.RawMessage(defaultDoc)}, 200)
	next := maps.Clone(body)
	next["key"] = "preview"
	c.call(t, "POST", "pages", next, 409)
	next["sourceVersion"] = 2
	c.call(t, "PATCH", path, M{"isTemplate": false}, 200)
	c.call(t, "POST", "pages", next, 409)
	next["fromTemplate"] = false
	c.call(t, "POST", "pages", next, 201)
	c.call(t, "DELETE", path, nil, 200)
	next["key"] = "removed"
	c.call(t, "POST", "pages", next, 404)
	next["fromTemplate"] = true
	c.call(t, "POST", "pages", next, 404)
	if replay := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", body, 201)); replay.ID != created.ID {
		t.Fatal(replay)
	}
	if tree := parsePageResult[[]M](t, c.call(t, "GET", "pages", nil, 200)); len(tree) != 3 {
		t.Fatal(tree)
	}
}

func TestTodayPage(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	initial := parsePageResult[M](t, c.call(t, "GET", "page-settings", nil, 200))
	if initial["timeZone"] != "Asia/Shanghai" || initial["userId"] == nil || initial["instanceId"] == nil {
		t.Fatal(initial)
	}
	c.call(t, "PUT", "timezone", M{"timeZone": "Bad/Zone"}, 400)
	c.call(t, "PUT", "timezone", M{"timeZone": "UTC", "baseUserId": uuid.NewString()}, 409)
	change := func(zone string) M {
		q := M{"timeZone": zone, "baseInstanceId": initial["instanceId"], "baseUserId": initial["userId"]}
		s := parsePageResult[M](t, c.call(t, "PUT", "timezone", q, 200))
		if s["timeZone"] != zone || s["userId"] != initial["userId"] || s["instanceId"] != initial["instanceId"] {
			t.Fatal(s)
		}
		q["date"] = s["date"]
		return q
	}
	day := change("Pacific/Honolulu")
	day["key"] = "a"
	tab := maps.Clone(day)
	tab["key"] = "b"
	id := c.createTogether(t, "today", day, tab, 200)
	info := parsePageResult[[]M](t, c.call(t, "GET", "pages", nil, 200))
	if len(info) != 1 || info[0]["dailyDate"] != day["date"] || info[0]["title"] != day["date"] {
		t.Fatal(info)
	}
	other.call(t, "POST", "today", day, 409)
	if second := parsePageResult[M](t, other.call(t, "GET", "page-settings", nil, 200)); second["timeZone"] != initial["timeZone"] {
		t.Fatal(second)
	}
	c.call(t, "POST", "pages", M{"baseInstanceId": initial["instanceId"], "title": "另一页", "key": "a"}, 400)
	path := "pages/" + id
	c.call(t, "PATCH", path, M{"title": "改名"}, 200)
	c.call(t, "PUT", path+"/content", M{"baseVersion": 1, "baseInstanceId": initial["instanceId"], "key": "edit", "doc": json.RawMessage(defaultDoc)}, 200)
	if got := parsePageResult[pageSnapshot](t, c.call(t, "POST", "today", tab, 200)); got.ID != id || got.Version != 2 {
		t.Fatal(got)
	}
	c.call(t, "DELETE", path, nil, 200)
	for _, key := range []string{"a", "b", "c"} {
		q := maps.Clone(day)
		q["key"] = key
		if msg := string(c.call(t, "POST", "today", q, 409)); !strings.Contains(msg, "恢复") {
			t.Fatal(msg)
		}
	}
	c.call(t, "POST", path+"/restore", nil, 200)
	if got := parsePageResult[pageSnapshot](t, c.call(t, "POST", "today", day, 200)); got.ID != id {
		t.Fatal(got)
	}

	// Comparing two UTC offsets exactly 24 hours apart exercises both sides
	// of midnight without changing the system clock or sleeping.
	tomorrow := change("Pacific/Kiritimati")
	start, err := time.Parse(time.DateOnly, day["date"].(string))
	if err != nil || start.AddDate(0, 0, 1).Format(time.DateOnly) != tomorrow["date"] {
		t.Fatalf("%v -> %v", day, tomorrow)
	}
	stale := maps.Clone(day)
	c.call(t, "POST", "today", stale, 409)
	stale["key"] = "next"
	c.call(t, "POST", "today", stale, 409)
	stale["timeZone"] = tomorrow["timeZone"]
	c.call(t, "POST", "today", stale, 409)
	tomorrow["key"] = "next"
	if got := parsePageResult[pageSnapshot](t, c.call(t, "POST", "today", tomorrow, 201)); got.ID == id {
		t.Fatal(got)
	}
}
