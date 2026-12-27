package server

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"
)

func scopedRequest(t *testing.T, client pagesClient, scope, method, path string, body M, status int) M {
	t.Helper()
	data, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(method, "/api/"+path, bytes.NewReader(data))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Thinkflow-Workspace", scope)
	req.Header.Set("X-Thinkflow-Preview", "1")
	req.AddCookie(client.cookie)
	w := httptest.NewRecorder()
	client.mux.ServeHTTP(w, req)
	if w.Code != status {
		t.Fatalf("%s %s returned %d, want %d", method, path, w.Code, status)
	}
	return parsePageResult[M](t, w.Body.Bytes())
}

func TestAccountToday(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	settings := parsePageResult[M](t, c.call(t, "GET", "page-settings", nil, 200))
	if settings["timeZone"] != "Asia/Shanghai" {
		t.Fatal(settings)
	}
	scope := settings["userId"].(string) + "/" + settings["instanceId"].(string)
	send := func(zone string, status int) M {
		return scopedRequest(t, c, scope, "PUT", "timezone", M{"timeZone": zone}, status)
	}
	send("Bogus/Zone", 400)
	scopedRequest(t, other, scope, "PUT", "timezone", M{"timeZone": "UTC"}, 409)
	updated := send("UTC", 200)
	if updated["timeZone"] != "UTC" {
		t.Fatal(updated)
	}
	body := M{"date": updated["date"], "timeZone": settings["timeZone"], "doc": json.RawMessage(defaultDoc)}
	today := func(status int) M {
		return scopedRequest(t, c, scope, "POST", "pages/today", body, status)
	}
	today(409)
	body["timeZone"] = "UTC"
	body["date"] = "2000-01-01"
	today(409)
	body["date"] = updated["date"]
	first := today(201)
	repeat := today(200)
	if first["id"] != repeat["id"] || first["dailyDate"] != updated["date"] || first["instanceId"] != updated["instanceId"] {
		t.Fatal(first, repeat)
	}
	page := parsePageResult[M](t, c.call(t, "GET", "pages/"+first["id"].(string), nil, 200))
	if page["dailyDate"] != updated["date"] {
		t.Fatal("date unavailable to offline reads")
	}
}

func TestPreviewRevisionWithPendingCollaboration(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	settings := parsePageResult[M](t, c.call(t, "GET", "page-settings", nil, 200))
	scope := settings["userId"].(string) + "/" + settings["instanceId"].(string)
	id := c.create(t, "来源", nil)
	path := "pages/" + id
	mark := func(value bool) {
		scopedRequest(t, c, scope, "PATCH", path, M{"isTemplate": value}, 200)
	}
	scopedRequest(t, c, scope+uuid.NewString(), "PATCH", path, M{"isTemplate": true}, 409)
	mark(true)
	source := scopedRequest(t, c, scope, "GET", path, nil, 200)
	if source["isTemplate"] != true {
		t.Fatal("missing personal template flag")
	}
	preview := M{"id": id, "version": source["version"], "revision": source["revision"], "personal": true}
	post := func(route string, body M, status int) M {
		return scopedRequest(t, c, scope, "POST", route, body, status)
	}
	t.Setenv("THINKFLOW_TEMPLATE_COPY_V1", "1")
	pilot := M{"sourceId": id, "parentId": nil, "key": uuid.NewString(), "title": "副本", "instanceId": settings["instanceId"], "preview": preview}
	client := M{"key": uuid.NewString(), "title": "普通副本", "doc": json.RawMessage(defaultDoc), "preview": preview}
	mark(false)
	post(templateRoute, pilot, 409)
	post("pages", client, 409)
	mark(true)
	// No archive has occurred yet. The page version is still one.
	if _, err := a.db.Exec(t.Context(), "INSERT INTO live_storage(page_id,pending) VALUES($1,$2)", id, liveDoc("已确认的协作编辑")); err != nil {
		t.Fatal(err)
	}
	post(templateRoute, pilot, 409)
	post("pages", client, 409)
	updated := scopedRequest(t, c, scope, "GET", path, nil, 200)
	if updated["version"] != source["version"] || updated["revision"] == source["revision"] {
		t.Fatal("collaboration preview not invalidated")
	}
	preview["revision"] = updated["revision"]
	client["doc"] = updated["doc"]
	serverCopy := post(templateRoute, pilot, 201)
	clientCopy := post("pages", client, 201)
	mark(false)
	if post(templateRoute, pilot, 200)["id"] != serverCopy["id"] || post("pages", client, 200)["id"] != clientCopy["id"] {
		t.Fatal("receipt replay required a mutable template")
	}
	preview["personal"] = false
	post(templateRoute, pilot, 409)
	post("pages", client, 409)
}
