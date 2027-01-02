package server

import (
	"bytes"
	"encoding/json"
	"mime"
	"mime/multipart"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
)

func TestMarkdownExportSnapshot(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	asset, _ := addExportAsset(t, a, c, []byte("图"))
	page := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "目录/示例"}, 201))
	section := uuid.NewString()
	self := "http://EXAMPLE.com:80/p/" + page.ID + "#b-" + section
	foreign := "https://foreign.example/p/" + page.ID + "#b-" + section
	sibling := "http://example.com/p/" + uuid.NewString() + "#b-" + section
	link := func(text, href string) M {
		return M{"type": "text", "text": text, "marks": []M{{"type": "link", "attrs": M{"href": href}}}}
	}
	doc := M{"type": "doc", "content": []M{
		{"type": "heading", "attrs": M{"level": 2, "id": section}, "content": []M{{"type": "text", "text": "第一章"}}},
		{"type": "paragraph", "content": []M{link("本页", self), link("其他站点", foreign), link("另一页", sibling), {"type": "text", "text": "下划线", "marks": []M{{"type": "underline"}}}}},
		{"type": "image", "attrs": M{"assetId": asset, "alt": "说明", "src": "/api/assets/" + asset}},
		{"type": "attachment", "attrs": M{"assetId": asset, "name": "文档.pdf"}},
	}}
	path := "pages/" + page.ID
	for i, d := range []any{doc, json.RawMessage(defaultDoc)} {
		c.call(t, "PUT", path+"/content", M{"baseVersion": i + 1, "baseInstanceId": page.InstanceID, "key": uuid.NewString(), "doc": d}, 200)
	}
	api := a.routes(nil)
	base := "/api/" + path + "/export.md"
	target := base + "?version=2&instanceId=" + page.InstanceID
	get := func(client pagesClient, method, href string, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, href, nil)
		if client.cookie != nil {
			req.AddCookie(client.cookie)
		}
		w := httptest.NewRecorder()
		api.ServeHTTP(w, req)
		if w.Code != status || status != 200 && w.Header().Get("Content-Disposition") != "" {
			t.Fatalf("%s: %d %s", href, w.Code, w.Body)
		}
		return w
	}
	w := get(c, "GET", target, 200)
	kind, params, err := mime.ParseMediaType(w.Header().Get("Content-Disposition"))
	if err != nil || kind != "attachment" || params["filename"] != "目录_示例.md" || w.Header().Get("Content-Type") != "text/markdown; charset=utf-8" || !strings.Contains(w.Header().Get("Cache-Control"), "no-store") || w.Header().Get("Content-Length") != strconv.Itoa(w.Body.Len()) {
		t.Fatal(w.Header())
	}
	assertRendered(t, w.Body.String(), `<a id="b-`+section+`"></a>`, "## 第一章", "[本页](#b-"+section+")", "[其他站点]("+foreign+")", "[另一页]("+sibling+")", "![说明](/api/assets/"+asset+")", "[文档.pdf](/api/assets/"+asset+")")
	warnings, err := url.PathUnescape(w.Header().Get("X-Markdown-Warnings"))
	if err != nil || !slices.Equal(parsePageResult[[]string](t, []byte(warnings)), []string{"Markdown 未保留格式：underline"}) {
		t.Fatal(warnings, err)
	}
	if head := get(c, "HEAD", target, 200); head.Body.Len() != 0 || head.Header().Get("Content-Length") != w.Header().Get("Content-Length") {
		t.Fatal(head.Header())
	}
	get(pagesClient{}, "GET", target, 401)
	get(other, "GET", target, 404)
	get(c, "GET", base, 400)
	get(c, "GET", base+"?version=2", 400)
	get(c, "GET", base+"?version=2&instanceId="+uuid.NewString(), 409)
	get(c, "GET", base+"?version=9&instanceId="+page.InstanceID, 404)
	c.call(t, "DELETE", path, nil, 200)
	get(c, "GET", target, 404)
}

func postMarkdown(a *App, c pagesClient, key, title string, md []byte, preview any) *httptest.ResponseRecorder {
	var b bytes.Buffer
	m := multipart.NewWriter(&b)
	f, _ := m.CreateFormFile("file", "手册.md")
	f.Write(md)
	if preview != nil {
		data, _ := json.Marshal(preview)
		m.WriteField("preview", string(data))
	}
	m.WriteField("title", title)
	m.Close()
	r := httptest.NewRequest("POST", "/api/pages/import.md", &b)
	if c.cookie != nil {
		r.AddCookie(c.cookie)
	}
	r.Header.Set("Content-Type", m.FormDataContentType())
	if key != "" {
		r.Header.Set("Idempotency-Key", key)
	}
	w := httptest.NewRecorder()
	a.routes(nil).ServeHTTP(w, r)
	return w
}

func TestMarkdownImportAtomicPreviewAndReplay(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	asset, _ := addExportAsset(t, a, c, []byte("image"))
	md := []byte("\xef\xbb\xbf# 指南\r\n\r\n正文\r\n\r\n![图](/api/assets/" + asset + ")\n\n---\n\n第五段")
	post := func(client pagesClient, key string, preview any) *httptest.ResponseRecorder {
		return postMarkdown(a, client, key, "手册", md, preview)
	}
	if w := post(pagesClient{}, "abc", nil); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := post(c, "", nil); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if w := post(other, "abc", nil); w.Code != 400 {
		t.Fatal(w.Code, w.Body)
	}
	w := post(c, "abc", M{"blocks": 4, "excerpt": "旧预览", "warnings": []string{}})
	if w.Code != 409 {
		t.Fatal(w.Code, w.Body)
	}
	reply := parsePageResult[struct {
		Preview struct {
			Blocks   int
			Excerpt  string
			Warnings []string
		}
	}](t, w.Body.Bytes())
	if reply.Preview.Blocks != 5 || reply.Preview.Excerpt != "指南 正文  " || reply.Preview.Warnings == nil {
		t.Fatal(w.Body)
	}
	assertCreationCounts(t, a, [5]int{0, 0, 1, 0, 0})
	preview := M{"blocks": 5, "excerpt": "指南 正文  ", "warnings": []string{}}
	var wg sync.WaitGroup
	var results [2]*httptest.ResponseRecorder
	for i := range results {
		wg.Go(func() { results[i] = post(c, "abc", preview) })
	}
	wg.Wait()
	id := createdID(t, results[0])
	if id != createdID(t, results[1]) || id != createdID(t, post(c, "abc", nil)) {
		t.Fatal("retry duplicated page")
	}
	snap := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+id, nil, 200))
	if snap.Title != "手册" || snap.Version != 1 || !bytes.Contains(snap.Doc, []byte(asset)) || !bytes.Contains(snap.Doc, []byte("第五段")) {
		t.Fatal(string(snap.Doc))
	}
	if w := postMarkdown(a, c, "abc", "另一个标题", md, nil); w.Code != 409 {
		t.Fatal(w.Code, w.Body)
	}
	if w := postMarkdown(a, c, "abc", "手册", []byte("# 改动"), nil); w.Code != 409 {
		t.Fatal(w.Code, w.Body)
	}
	assertCreationCounts(t, a, [5]int{1, 1, 1, 1, 1})
	if createdID(t, post(c, "separate", preview)) == id {
		t.Fatal("intentional second import suppressed")
	}
	assertCreationCounts(t, a, [5]int{2, 2, 1, 2, 2})
}

func TestMarkdownReimportInlineEdges(t *testing.T) {
	var r portableRenderer
	r.left = maxMarkdownSize
	r.link = func(s string) string { return s }
	bold := editorMark{Type: "bold"}
	link := editorMark{Type: "link", Attrs: M{"href": "https://example.com/a(b)?p=x&y=z"}}
	run := func(value string, marks ...editorMark) editorNode {
		return editorNode{Type: "text", Text: value, Marks: marks}
	}
	root := editorNode{Type: "doc", Content: []editorNode{
		{Type: "paragraph", Content: []editorNode{run("甲"), run("。", bold), run("乙")}},
		{Type: "paragraph", Content: []editorNode{run("前", bold), run("中", link, bold), run("后", bold)}},
	}}
	data := r.markdown(root)
	doc, _, err := parseMarkdown(t.Context(), data)
	if err != nil {
		t.Fatal(err)
	}
	var output editorNode
	if err = json.Unmarshal(doc.raw, &output); err != nil {
		t.Fatal(err)
	}
	if len(output.Content) != 2 || portableText(output) != "甲。乙前中后" {
		t.Fatalf("lost text or boundaries: %s -> %s", data, doc.raw)
	}
	for i, p := range output.Content {
		if len(p.Content) != 3 || !slices.ContainsFunc(p.Content[1].Marks, func(m editorMark) bool { return m.Type == "bold" }) {
			t.Fatalf("missing emphasis in paragraph %d: %s -> %s", i, data, doc.raw)
		}
	}
	if !slices.ContainsFunc(output.Content[1].Content[1].Marks, func(m editorMark) bool { return m.Attrs["href"] == link.Attrs["href"] }) {
		t.Fatalf("link changed: %s -> %s", data, doc.raw)
	}
}

func TestMarkdownImportRejectionAndPreviewLimits(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	key := uuid.NewString()
	for _, tt := range []struct {
		input   []byte
		preview any
		code    int
	}{
		{[]byte{0xff}, nil, 400},
		{[]byte("中\x00文"), nil, 400},
		{bytes.Repeat([]byte{'a'}, maxMarkdownSize+1), nil, 413},
		{[]byte("正文"), M{"blocks": 1, "warnings": "无"}, 400},
		{[]byte("正文"), M{"blocks": 1, "excerpt": strings.Repeat("🚄", 181), "warnings": []string{}}, 400},
	} {
		if w := postMarkdown(a, c, key, "导入", tt.input, tt.preview); w.Code != tt.code {
			t.Errorf("expected %d, got %d: %s", tt.code, w.Code, w.Body)
		}
	}
	for range cap(a.imports) {
		a.imports <- struct{}{}
	}
	if w := postMarkdown(a, c, key, "导入", []byte("正文"), nil); w.Code != 429 {
		t.Fatal(w.Code)
	}
	for range cap(a.imports) {
		<-a.imports
	}
	assertCreationCounts(t, a, [5]int{})
	s := strings.Repeat("🚄", 180)
	preview := markdownPreview{Blocks: 1, Excerpt: s, Warnings: []string{}}
	createdID(t, postMarkdown(a, c, key, "导入", []byte(s+"结束"), preview))
	assertCreationCounts(t, a, [5]int{1, 1, 0, 0, 1})
}

func TestMarkdownLiteralURLs(t *testing.T) {
	const address = "https://example.org/中文_a?x=b&c=d"
	r := portableRenderer{left: maxMarkdownSize}
	md := r.markdown(editorNode{Content: []editorNode{{Type: "paragraph", Content: []editorNode{{Type: "text", Text: address}}}}})
	for _, input := range []string{address, "https\\://example.org/中文_a?x=b\\&c=d", string(md)} {
		blocks, warnings := parsedMarkdown(t, input, "paragraph")
		nodes := blocks[0].Content
		if len(warnings) != 0 || len(nodes) != 1 || nodes[0].Text != address || len(nodes[0].Marks) != 1 || nodes[0].Marks[0].Attrs["href"] != address {
			t.Errorf("%q -> %v, %v", input, nodes, warnings)
		}
	}
}
