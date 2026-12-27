package server

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestDocumentIndexFromStoredSnapshot(t *testing.T) {
	const file = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	const linked = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	raw := json.RawMessage(`{"type":"doc","content":[
		{"type":"table","content":[{"type":"tableRow","content":[{"type":"tableCell","content":[
			{"type":"paragraph","content":[
				{"type":"text","text":"接线","marks":[{"type":"link","attrs":{"href":"/api/assets/` + linked + `"}}]},
				{"type":"hardBreak"},
				{"type":"text","text":"说明","marks":[{"type":"link","attrs":{"href":"https://example.org/api/assets/cccccccc-cccc-4ccc-8ccc-cccccccccccc"}}]}
			]}
		]}]}]},
		{"type":"image","attrs":{"src":"/api/assets/` + strings.ToUpper(file) + `","alt":"配图","name":"文件名"}},
		{"type":"attachment","attrs":{"assetId":"` + file + `","alt":"","name":"附件","title":"标题"}}
	]}`)
	saved, err := inspectDocument(raw, true)
	if err != nil {
		t.Fatal(err)
	}
	rebuilt, err := inspectDocument(saved.raw, false)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(saved.index.blocks, rebuilt.index.blocks) || !slices.Equal(saved.index.assets, rebuilt.index.assets) {
		t.Fatal("rebuilding the stored snapshot changed the index")
	}
	want := []string{"", "", "", "接线\n说明", "配图", "附件"}
	if len(rebuilt.index.blocks) != len(want) {
		t.Fatalf("blocks: %+v", rebuilt.index.blocks)
	}
	for i, body := range want {
		if got := rebuilt.index.blocks[i].Body; got != body {
			t.Errorf("block %d: got %q, want %q", i, got, body)
		}
	}
	if !slices.Equal(rebuilt.index.assets, []string{linked, file}) {
		t.Fatalf("expected only distinct local assets in document order, got %v", rebuilt.index.assets)
	}
}

func TestInvalidMarksDoNotYieldAssetReference(t *testing.T) {
	asset := uuid.NewString()
	marks := []editorMark{
		{Type: "link", Attrs: M{"href": "/api/assets/" + asset}},
		{Type: "code"},
	}
	if target, err := validateMarks(marks); err == nil || target != (linkTarget{}) {
		t.Fatalf("invalid marks yielded target %+v, error %v", target, err)
	}
}

func TestDocumentProjectsLinksWithoutDuplicatingRuns(t *testing.T) {
	page, block, src := uuid.NewString(), uuid.NewString(), uuid.NewString()
	href := "/p/" + page
	p := linkParagraph(src, linkText("一", href), linkText("二", "/p/"+strings.ToUpper(page)), linkText("三", href+"#b-"+block),
		linkText("四", "#b-"+block), linkText("五", "https://example.com"+href))
	raw, err := json.Marshal(editorNode{Type: "doc", Content: []editorNode{p}})
	if err != nil {
		t.Fatal(err)
	}
	doc, err := inspectDocument(raw, false)
	if err != nil {
		t.Fatal(err)
	}
	links := doc.index.links
	if len(links) != 2 || links[0] != (pageLink{src, page, ""}) || links[1] != (pageLink{src, page, block}) {
		t.Fatalf("unexpected links: %+v", links)
	}
}

func TestDocumentBlocksLinksAndOutline(t *testing.T) {
	file := uuid.NewString()
	page := uuid.NewString()
	raw := json.RawMessage(fmt.Sprintf(`{"type":"doc","content":[
        {"type":"heading","attrs":{"level":2},"content":[
          {"type":"text","text":"标题","marks":[{"type":"link","attrs":{"href":"/p/%s#b-%s"}}]},
          {"type":"hardBreak"},{"type":"text","text":"说明"}]},
        {"type":"blockquote","content":[{"type":"heading","attrs":{"level":3},"content":[{"type":"text","text":"引用标题"}]}]},
        {"type":"paragraph","content":[{"type":"text","text":"文件","marks":[{"type":"link","attrs":{"href":"/api/assets/%s"}}]}]},
        {"type":"attachment","attrs":{"name":"附件","assetId":"%s"}}
    ]}`, page, uuid.NewString(), file, file))
	if _, err := inspectDocument(raw, false); err == nil {
		t.Fatal("missing IDs were accepted by strict validation")
	}
	d, err := inspectDocument(raw, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(d.index.blocks) != 5 || d.index.blocks[1].Body != "" || d.index.blocks[2].Body != "引用标题" || d.index.blocks[4].Body != "附件" {
		t.Fatal(d.index.blocks)
	}
	if len(d.index.assets) != 1 || d.index.assets[0] != file {
		t.Fatal(d.index.assets)
	}
	if _, err := inspectDocument(d.raw, false); err != nil {
		t.Fatal("assigned IDs were not persisted", err)
	}
	outline, err := pageOutline(d.raw)
	if err != nil || len(outline) != 1 || outline[0].ID != d.index.blocks[0].ID || outline[0].Level != 2 || outline[0].Text != "标题\n说明" {
		t.Fatalf("outline %+v: %v", outline, err)
	}
}

func TestMergedTableRow(t *testing.T) {
	raw := json.RawMessage(`{"type":"doc","content":[{"type":"table","content":[
		{"type":"tableRow","content":[{"type":"tableCell","attrs":{"rowspan":2},"content":[{"type":"paragraph"}]}]},
		{"type":"tableRow"}
	]}]}`)
	doc, err := inspectDocument(raw, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := inspectDocument(doc.raw, false); err != nil {
		t.Fatal("cannot save table with a fully spanned row", err)
	}
}

func TestDocumentValidation(t *testing.T) {
	id := uuid.NewString()
	cases := []string{
		`{"type":"table","content":[{"type":"paragraph"}]}`,
		`{"type":"tableCell","content":[]}`,
		`{"type":"paragraph","content":[{"type":"heading","attrs":{"level":2}}]}`,
		`{"type":"taskList","content":[{"type":"taskItem","content":[{"type":"blockquote","content":[{"type":"paragraph"}]}]}]}`,
		`{"type":"paragraph","content":[{"type":"text","text":"正文","marks":[{"type":"unknown"}]}]}`,
		`{"type":"paragraph","content":[{"type":"text","text":"正文","marks":[{"type":"bold"},{"type":"bold"}]}]}`,
		`{"type":"paragraph","content":[{"type":"text","text":"正文","marks":[{"type":"bold"},{"type":"code"}]}]}`,
		`{"type":"codeBlock","content":[{"type":"text","text":"正文","marks":[{"type":"bold"}]}]}`,
		`{"type":"heading","attrs":{"level":1.5}}`,
		`{"type":"image","attrs":{"assetId":["bad"]}}`,
		`{"type":"image","attrs":{"assetId":"` + id + `","src":"https://example.org/"}}`,
		`{"type":"image","attrs":{"assetId":"` + id + `","src":"/api/assets/` + uuid.NewString() + `"}}`,
		`{"type":"paragraph","attrs":{"id":"` + id + `"}},{"type":"paragraph","attrs":{"id":"` + strings.ToUpper(id) + `"}}`,
		strings.Repeat(`{"type":"blockquote","content":[`, 71) + `{"type":"paragraph"}` + strings.Repeat("]}", 71),
	}
	for _, href := range []string{"", "/p/invalid", "/P/" + id, "#b-negative", "javascript:alert(1)", "//host/", "https://", "mailto:/path", "https://example.org/a b", "https://example.org/100%"} {
		cases = append(cases, `{"type":"paragraph","content":[{"type":"text","text":"正文","marks":[{"type":"link","attrs":{"href":"`+href+`"}}]}]}`)
	}
	for _, content := range cases {
		doc := json.RawMessage(`{"type":"doc","content":[` + content + `]}`)
		if !json.Valid(doc) {
			t.Fatal("malformed fixture", content)
		}
		if _, err := inspectDocument(doc, true); err == nil {
			t.Errorf("invalid node accepted: %s", content)
		}
	}
}
