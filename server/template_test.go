package server

import (
	"bytes"
	"encoding/json"
	"maps"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/google/uuid"
)

func TestTemplateCopyReplay(t *testing.T) {
	t.Setenv("THINKFLOW_TEMPLATE_COPY_V1", "1")
	a := testApp(t)
	c := newPagesClient(t, a)
	src := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "来源"}, 201))
	req := M{"key": uuid.NewString(), "instanceId": src.InstanceID, "sourceId": src.ID, "title": "副本", "parentId": nil}
	post := func(status int) pageSnapshot {
		return parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages/from-template", req, status))
	}
	first := post(201)
	c.call(t, "DELETE", "pages/"+src.ID, nil, 200)
	again := post(200)
	if first.ID == "" || first.ID == src.ID || again.ID != first.ID || first.Version != 1 || first.InstanceID != src.InstanceID {
		t.Fatal(first, again)
	}
	c.call(t, "DELETE", "pages/"+first.ID, nil, 200)
	c.call(t, "POST", "pages/from-template", req, 404)
	req["title"] = "改名"
	c.call(t, "POST", "pages/from-template", req, 409)
}

const templateRoute = "pages/from-template"

func templateInput(src pageSnapshot) M {
	return M{"key": uuid.NewString(), "instanceId": src.InstanceID, "sourceId": src.ID, "title": "新副本", "parentId": nil}
}

func TestTemplateCopyConcurrent(t *testing.T) {
	t.Setenv("THINKFLOW_TEMPLATE_COPY_V1", "1")
	a := testApp(t)
	c := newPagesClient(t, a)
	src := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "来源"}, 201))
	req := templateInput(src)
	var wg sync.WaitGroup
	var results [6]*httptest.ResponseRecorder
	for i := range results {
		wg.Go(func() { results[i] = c.request("POST", templateRoute, req) })
	}
	wg.Wait()
	created := 0
	var id string
	for _, w := range results {
		if w.Code == 201 {
			created++
		} else if w.Code != 200 {
			t.Fatalf("copy HTTP %d", w.Code)
		}
		got := parsePageResult[pageSnapshot](t, w.Body.Bytes())
		if got.ID == "" || (id != "" && id != got.ID) {
			t.Fatal("different receipts")
		}
		id = got.ID
	}
	var pages, versions, receipts int
	if err := a.db.QueryRow(t.Context(), `SELECT (SELECT count(*) FROM pages WHERE id<>$1),
       (SELECT count(*) FROM page_versions WHERE page_id<>$1), (SELECT count(*) FROM page_actions)`, src.ID).Scan(&pages, &versions, &receipts); err != nil {
		t.Fatal(err)
	}
	if created != 1 || pages != 1 || versions != 1 || receipts != 1 {
		t.Fatal(created, pages, versions, receipts)
	}
}

func TestTemplateCopyScopeAndRollback(t *testing.T) {
	t.Setenv("THINKFLOW_TEMPLATE_COPY_V1", "1")
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	src := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "来源"}, 201))
	foreign := other.create(t, "不可用页", nil)
	req := templateInput(src)
	invalid := func(key string, val any, code int) {
		t.Helper()
		body := maps.Clone(req)
		body[key] = val
		c.call(t, "POST", templateRoute, body, code)
	}
	for _, key := range []string{"key", "sourceId", "instanceId", "parentId", "title"} {
		invalid(key, "", 400)
	}
	noParent := maps.Clone(req)
	delete(noParent, "parentId")
	c.call(t, "POST", templateRoute, noParent, 400)
	invalid("doc", json.RawMessage(defaultDoc), 400)
	invalid("sourceId", foreign, 404)
	invalid("sourceId", uuid.NewString(), 404)
	invalid("parentId", foreign, 400)
	invalid("instanceId", uuid.NewString(), 409)
	other.call(t, "POST", templateRoute, req, 404)
	body, _ := json.Marshal(req)
	send := func(want int) {
		t.Helper()
		r := httptest.NewRequest("POST", "/api/"+templateRoute, bytes.NewReader(body))
		r.AddCookie(c.cookie)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Thinkflow-Workspace", uuid.NewString()+"/"+src.InstanceID)
		w := httptest.NewRecorder()
		c.mux.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("workspace mismatch returned %d", w.Code)
		}
	}
	send(409)
	first := parsePageResult[pageSnapshot](t, c.call(t, "POST", templateRoute, req, 201))
	send(409)
	invalid("sourceId", foreign, 409)
	invalid("parentId", src.ID, 409)
	invalid("instanceId", uuid.NewString(), 409)
	c.call(t, "POST", "pages", M{"key": req["key"], "title": req["title"]}, 409)
	req["key"] = uuid.NewString()
	c.call(t, "POST", "pages", M{"key": req["key"], "title": req["title"]}, 201)
	c.call(t, "POST", templateRoute, req, 409)
	c.call(t, "DELETE", "pages/"+src.ID, nil, 200)
	req["key"] = uuid.NewString()
	req["parentId"] = src.ID
	invalid("sourceId", first.ID, 400)
	req["parentId"] = nil
	c.call(t, "POST", templateRoute, req, 404)
	if pages := parsePageResult[[]pageMeta](t, c.call(t, "GET", "pages", nil, 200)); len(pages) != 3 {
		t.Fatal("rejected copies left pages")
	}
}

func TestTemplateCopyCapabilityAndDisable(t *testing.T) {
	t.Setenv("THINKFLOW_TEMPLATE_COPY_V1", "1")
	a := testApp(t)
	c := newPagesClient(t, a)
	a.registerAuth(c.mux)
	src := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "来源"}, 201))
	capability := func(enabled bool) {
		t.Helper()
		var me struct {
			Instance string          `json:"instanceId"`
			Caps     map[string]bool `json:"capabilities"`
		}
		if err := json.Unmarshal(c.call(t, "GET", "me", nil, 200), &me); err != nil || me.Instance != src.InstanceID || me.Caps["templateCopyV1"] != enabled {
			t.Fatal("capability mismatch", err)
		}
	}
	capability(true)
	req := templateInput(src)
	first := parsePageResult[pageSnapshot](t, c.call(t, "POST", templateRoute, req, 201))
	t.Setenv("THINKFLOW_TEMPLATE_COPY_V1", "0")
	capability(false)
	again := parsePageResult[pageSnapshot](t, c.call(t, "POST", templateRoute, req, 200))
	if again.ID != first.ID {
		t.Fatal("lost receipt after disabling")
	}
	req["key"] = uuid.NewString()
	c.call(t, "POST", templateRoute, req, 409)
	c.call(t, "POST", "pages", M{"title": "旧接口", "key": req["key"]}, 201)
}

func TestTemplateCopyPendingAndAssets(t *testing.T) {
	t.Setenv("THINKFLOW_TEMPLATE_COPY_V1", "1")
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	src := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "来源"}, 201))
	parent := c.create(t, "目标目录", nil)
	c.create(t, "来源的子页", src.ID)
	c.call(t, "PUT", "pages/"+src.ID+"/content", M{"baseVersion": 1, "baseInstanceId": src.InstanceID, "key": "edit", "doc": json.RawMessage(defaultDoc)}, 200)
	for _, sql := range []string{
		"INSERT INTO page_forms(page_id,fields) VALUES ($1,ARRAY['题目'])",
		"INSERT INTO form_responses(page_id,request_id,fields,answers) VALUES ($1,gen_random_uuid(),ARRAY['题目'],ARRAY['回答'])",
		"UPDATE pages SET share_mode='write',share_token_hash=repeat('a',64),share_instance_id=" + instanceField + " WHERE id=$1",
	} {
		if _, err := a.db.Exec(t.Context(), sql, src.ID); err != nil {
			t.Fatal(err)
		}
	}
	assetFor := func(client pagesClient) string {
		t.Helper()
		var asset string
		if err := a.db.QueryRow(t.Context(), `INSERT INTO assets(owner_id,name,mime,size,sha256)
          SELECT user_id,'配图.png','image/png',1,repeat('a',64) FROM auth_sessions WHERE token_hash=$1 RETURNING id`, sessionDigest(client.cookie.Value)).Scan(&asset); err != nil {
			t.Fatal(err)
		}
		return asset
	}
	block, nested, image := uuid.NewString(), uuid.NewString(), uuid.NewString()
	link := func(href string) M {
		return M{"type": "text", "text": "跳转", "marks": []M{{"type": "link", "attrs": M{"href": href}}}}
	}
	setPending := func(asset string) {
		t.Helper()
		pending := M{"type": "doc", "content": []M{
			{"type": "blockquote", "attrs": M{"id": block}, "content": []M{{"type": "paragraph", "attrs": M{"id": nested}, "content": []M{
				link("#b-" + nested), link("/p/" + src.ID + "#b-" + image), link("/p/" + parent + "#b-" + nested),
			}}}},
			{"type": "image", "attrs": M{"id": image, "assetId": asset, "src": "/api/assets/" + asset}},
		}}
		if _, err := a.db.Exec(t.Context(), `INSERT INTO live_storage(page_id,pending) VALUES($1,$2)
          ON CONFLICT(page_id) DO UPDATE SET pending=EXCLUDED.pending`, src.ID, pending); err != nil {
			t.Fatal(err)
		}
	}
	req := templateInput(src)
	req["parentId"] = parent
	// Force a late failure at the attachment ownership check. No orphaned page, version or receipt.
	setPending(assetFor(other))
	c.call(t, "POST", templateRoute, req, 400)
	var count int
	if err := a.db.QueryRow(t.Context(), "SELECT count(*) FROM pages WHERE parent_id=$1", parent).Scan(&count); err != nil || count != 0 {
		t.Fatal("orphan copy", count, err)
	}
	asset := assetFor(c)
	setPending(asset)
	result := parsePageResult[pageSnapshot](t, c.call(t, "POST", templateRoute, req, 201))
	copy := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+result.ID, nil, 200))
	if copy.Version != 1 || copy.ParentID == nil || *copy.ParentID != parent || copy.Title != req["title"] {
		t.Fatal("incorrect copy metadata")
	}
	var root editorNode
	if err := json.Unmarshal(copy.Doc, &root); err != nil || len(root.Content) != 2 {
		t.Fatal("pending document missing", err)
	}
	quote, picture := root.Content[0], root.Content[1]
	para := quote.Content[0]
	old := map[any]bool{block: true, nested: true, image: true}
	for _, node := range []editorNode{quote, para, picture} {
		id, ok := node.Attrs["id"].(string)
		if !ok || !validUUID(id) || old[id] {
			t.Fatal("missing or reused block ID")
		}
		old[id] = true
	}
	for i, expected := range []string{"#b-" + para.Attrs["id"].(string), "#b-" + picture.Attrs["id"].(string), "/p/" + parent + "#b-" + nested} {
		if para.Content[i].Marks[0].Attrs["href"] != expected {
			t.Fatal("incorrect anchor", i)
		}
	}
	if picture.Attrs["assetId"] != asset {
		t.Fatal("asset changed")
	}
	var valid bool
	if err := a.db.QueryRow(t.Context(), `SELECT
        (SELECT count(*) FROM blocks WHERE page_id=$1)=3 AND
        EXISTS (SELECT FROM blocks WHERE page_id=$1 AND body='跳转跳转跳转') AND
        EXISTS (SELECT FROM version_assets WHERE page_id=$1 AND version=1 AND asset_id=$2) AND
        NOT EXISTS (SELECT FROM pages WHERE parent_id=$1) AND
        NOT EXISTS (SELECT FROM live_documents WHERE page_id=$1) AND
        NOT EXISTS (SELECT FROM page_forms WHERE page_id=$1) AND
        NOT EXISTS (SELECT FROM form_responses WHERE page_id=$1) AND
        EXISTS (SELECT FROM pages WHERE id=$1 AND share_token_hash IS NULL) AND
        (SELECT count(*) FROM page_versions WHERE page_id=$1)=1 AND
        EXISTS (SELECT FROM live_documents WHERE page_id=$3 AND pending IS NOT NULL)`, result.ID, asset, src.ID).Scan(&valid); err != nil || !valid {
		t.Fatal("copy side effects or missing index", err)
	}
}

func TestTemplateCopySourcePagePaths(t *testing.T) {
	const id = "abcdef12-3456-4789-8123-000000000001"
	const origin = "https://nas.example"
	for _, tc := range []struct {
		name string
		path string
		want bool
	}{
		{"fragment", "", true},
		{"relative", "/p/" + id, true},
		{"same host", "https://NAS.example/p/ABCDEF12-3456-4789-8123-000000000001", true},
		{"case-sensitive route", origin + "/P/" + id, false},
		{"different host", origin + ".invalid/p/" + id, false},
		{"credentials", "https://user@nas.example/p/" + id, false},
		{"query", origin + "/p/" + id + "?mode=read", false},
		{"normalized", origin + "/a/../p/" + id, false},
		{"other page", origin + "/p/" + uuid.NewString(), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := sourcePagePath(tc.path, id, origin); got != tc.want {
				t.Errorf("source path = %t, want %t", got, tc.want)
			}
		})
	}
}
