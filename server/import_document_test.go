package server

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const (
	oldPage      = "008d268a-1111-4111-8111-000000000001"
	oldBlock     = "008d268a-1111-4111-8111-000000000002"
	oldAsset     = "008d268a-1111-4111-8111-000000000003"
	otherPage    = "008d268a-1111-4111-8111-000000000004"
	importOrigin = "https://former.example"
	oldPath      = "assets/" + oldAsset + ".png"
)

func portableFixture(links ...string) []byte {
	var text []editorNode
	for _, href := range links {
		text = append(text, editorNode{Type: "text", Text: "跳转", Marks: []editorMark{{Type: "link", Attrs: M{"href": href}}}})
	}
	doc := editorNode{Type: "doc", Content: []editorNode{
		{Type: "paragraph", Content: text},
		{Type: "heading", Attrs: M{"level": 2, "id": oldBlock}},
		{Type: "image", Attrs: M{"assetId": oldAsset, "src": "/api/assets/" + oldAsset}},
		{Type: "attachment", Attrs: M{"assetId": oldAsset, "name": "图片"}},
	}}
	raw, _ := json.Marshal(doc)
	return raw
}

func checkCopy(t *testing.T, doc document, asset string, targets []string) {
	t.Helper()
	var root editorNode
	if err := json.Unmarshal(doc.raw, &root); err != nil {
		t.Fatal(err)
	}
	if len(doc.blocks) != 4 || len(root.Content) != 4 || !slices.Equal(doc.assets, []string{asset}) {
		t.Fatalf("unexpected index: %s %v", doc.raw, doc.assets)
	}
	for i, n := range root.Content {
		id := doc.blocks[i].ID
		if !validUUID(id) || id == oldBlock || id != n.Attrs["id"] {
			t.Errorf("block %d not remapped: %s", i, id)
		}
	}
	if root.Content[2].Attrs["src"] != "/api/assets/"+asset || root.Content[2].Attrs["assetId"] != asset || root.Content[3].Attrs["assetId"] != asset {
		t.Errorf("wrong attachment mapping: %s", doc.raw)
	}
	var got []string
	for _, n := range root.Content[0].Content {
		for _, m := range n.Marks {
			got = append(got, m.Attrs["href"].(string))
		}
	}
	if !slices.Equal(got, targets) {
		t.Errorf("links %q, want %q", got, targets)
	}
}

func TestCopyDocumentOnlyRemapsLocalAnchors(t *testing.T) {
	own := "/p/" + oldPage + "#b-" + oldBlock
	other := importOrigin + "/p/" + otherPage + "#b-" + oldBlock
	external := "https://elsewhere.example" + own
	asset := "/api/assets/" + oldAsset
	raw := portableFixture("#b-"+oldBlock, own, importOrigin+own, other, external, asset)
	doc, err := copyDocument(raw, oldPage, importOrigin)
	if err != nil {
		t.Fatal(err)
	}
	anchor := "#b-" + doc.blocks[1].ID
	checkCopy(t, doc, oldAsset, []string{anchor, anchor, anchor, other, external, asset})
}

type zipFixture struct {
	manifest portableManifest
	files    map[string][]byte
	extra    string
	method   uint16
}

func newZipFixture(raw []byte) zipFixture {
	data := []byte("本地图片")
	asset := portableAsset{ID: oldAsset, Name: "插图.png", MIME: "image/png", Size: int64(len(data)), SHA256: fmt.Sprintf("%x", sha256.Sum256(data)), Path: oldPath}
	return zipFixture{
		manifest: portableManifest{Format: "new-level-document", Version: 1, Title: "手册", PageID: oldPage, Origin: importOrigin,
			DocumentSHA256: fmt.Sprintf("%x", sha256.Sum256(raw)), Assets: []portableAsset{asset}, Warnings: []string{}, ExternalLinks: []string{}},
		files: map[string][]byte{"document.json": raw, "index.html": {}, "document.md": {}, oldPath: data},
	}
}

func (p zipFixture) open(t *testing.T) (*os.File, int64) {
	t.Helper()
	dst, err := os.CreateTemp(t.TempDir(), "input-*.zip")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { dst.Close() })
	z := zip.NewWriter(dst)
	add := func(name string, data []byte) {
		w, err := z.CreateHeader(&zip.FileHeader{Name: name, Method: p.method})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = w.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok := p.files["manifest.json"]; !ok {
		manifest, err := json.Marshal(p.manifest)
		if err != nil {
			t.Fatal(err)
		}
		add("manifest.json", manifest)
	}
	for name, data := range p.files {
		add(name, data)
	}
	if p.extra != "" {
		add(p.extra, nil)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	stat, err := dst.Stat()
	if err != nil {
		t.Fatal(err)
	}
	return dst, stat.Size()
}

func TestReadPortableRemapsPageBlockAndSharedAssets(t *testing.T) {
	own := "/p/" + oldPage
	other := "/p/" + otherPage + "#b-" + oldBlock
	external := "https://elsewhere.example" + own
	raw := portableFixture(own, "#document", importOrigin+own+"#b-"+oldBlock, other, external, importOrigin+"/api/assets/"+oldAsset)
	p := newZipFixture(raw)
	f, size := p.open(t)
	dir := t.TempDir()
	doc, assets, err := readPortable(t.Context(), f, size, dir, 1024, "https://restored.example")
	if err != nil {
		t.Fatal(err)
	}
	if len(assets) != 1 || assets[0].ID == oldAsset || filepath.Dir(assets[0].Path) != dir {
		t.Fatalf("staged assets = %v", assets)
	}
	if data, err := os.ReadFile(assets[0].Path); err != nil || string(data) != "本地图片" {
		t.Fatalf("data %q, err %v", data, err)
	}
	first := "#b-" + doc.blocks[0].ID
	checkCopy(t, doc, assets[0].ID, []string{first, first, "#b-" + doc.blocks[1].ID, importOrigin + other, external, "/api/assets/" + assets[0].ID})
}

func TestReadPortableRejectsInvalidArchives(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(*zipFixture)
	}{
		{"traversal", func(p *zipFixture) { p.extra = "../outside" }},
		{"duplicate", func(p *zipFixture) { p.extra = oldPath }},
		{"compressed", func(p *zipFixture) { p.method = zip.Deflate }},
		{"missing", func(p *zipFixture) { delete(p.files, "index.html") }},
		{"unknown", func(p *zipFixture) { p.extra = "assets/" + otherPage + ".bin" }},
		{"corrupt document", func(p *zipFixture) { p.files["document.json"] = []byte(defaultDoc) }},
		{"corrupt asset", func(p *zipFixture) { p.files[oldPath] = []byte("不同图片") }},
		{"size", func(p *zipFixture) { p.manifest.Assets[0].Size++ }},
		{"mime", func(p *zipFixture) { p.manifest.Assets[0].MIME = "image/jpeg" }},
		{"origin", func(p *zipFixture) { p.manifest.Origin = "https://example.org/subpath" }},
		{"manifest", func(p *zipFixture) { p.manifest.Warnings = nil }},
		{"unreferenced", func(p *zipFixture) { *p = newZipFixture([]byte(defaultDoc)) }},
		{"unknown attachment link", func(p *zipFixture) { *p = newZipFixture(portableFixture("/api/assets/" + otherPage)) }},
		{"absolute attachment link", func(p *zipFixture) { *p = newZipFixture(portableFixture(importOrigin + "/api/assets/" + otherPage)) }},
		{"conflicting IDs", func(p *zipFixture) {
			*p = newZipFixture([]byte(strings.Replace(string(portableFixture()), "/api/assets/"+oldAsset, "/api/assets/"+otherPage, 1)))
		}},
		{"duplicate blocks", func(p *zipFixture) {
			*p = newZipFixture([]byte(strings.Replace(string(portableFixture()), `"type":"paragraph"`, `"type":"paragraph","attrs":{"id":"`+oldBlock+`"}`, 1)))
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newZipFixture(portableFixture())
			tc.edit(&p)
			f, size := p.open(t)
			_, assets, err := readPortable(t.Context(), f, size, t.TempDir(), 1024, importOrigin)
			if e, ok := err.(*apiError); !ok || e.status != 400 || len(assets) > 0 {
				t.Fatalf("assets %v, error %v", assets, err)
			}
		})
	}
}

func TestReadPortableLimitsAndCancellation(t *testing.T) {
	f, size := newZipFixture(portableFixture()).open(t)
	for _, limits := range [][2]int64{{maxPortableSize + 1, 1024}, {size, 1}} {
		_, _, err := readPortable(t.Context(), f, limits[0], t.TempDir(), limits[1], importOrigin)
		if e, ok := err.(*apiError); !ok || e.status != 413 {
			t.Fatalf("limits %v, error %v", limits, err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, _, err := readPortable(ctx, f, size, t.TempDir(), 1024, importOrigin)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
}

func TestReadPortableRejectsAmbiguousJSON(t *testing.T) {
	for _, tc := range []struct{ entry, old, replacement string }{
		{"document.json", `"type":"doc"`, `"type":"unknown","type":"doc"`},
		{"document.json", `"type":"doc"`, `"Type":"unknown","type":"doc"`},
		{"manifest.json", `"version":1`, `"version":2,"version":1`},
		{"manifest.json", `"warnings":[]`, `"warnings":[null]`},
		{"manifest.json", `"origin":"https://former.example"`, `"origin":null`},
	} {
		t.Run(tc.replacement, func(t *testing.T) {
			p := newZipFixture(portableFixture())
			raw := p.files[tc.entry]
			if tc.entry == "manifest.json" {
				raw, _ = json.Marshal(p.manifest)
			}
			if !strings.Contains(string(raw), tc.old) {
				t.Fatal("fixture missing JSON key")
			}
			p.files[tc.entry] = []byte(strings.Replace(string(raw), tc.old, tc.replacement, 1))
			p.manifest.DocumentSHA256 = fmt.Sprintf("%x", sha256.Sum256(p.files["document.json"]))
			f, size := p.open(t)
			_, _, err := readPortable(t.Context(), f, size, t.TempDir(), 1024, importOrigin)
			if e, ok := err.(*apiError); !ok || e.status != 400 {
				t.Fatalf("error = %v", err)
			}
		})
	}
}

func TestReadPortableNoAssetsOrOrigin(t *testing.T) {
	p := newZipFixture([]byte(defaultDoc))
	delete(p.files, oldPath)
	p.manifest.Assets = []portableAsset{}
	raw, _ := json.Marshal(p.manifest)
	p.files["manifest.json"] = []byte(strings.Replace(string(raw), `"origin":"https://former.example",`, "", 1))
	f, size := p.open(t)
	doc, assets, err := readPortable(t.Context(), f, size, t.TempDir(), 1024, importOrigin)
	if err != nil || len(assets) != 0 || len(doc.blocks) != 1 {
		t.Fatalf("error %v, blocks %d, attachments %d", err, len(doc.blocks), len(assets))
	}
}

func TestReadPortableRejectsDestinationAssetNotInPackage(t *testing.T) {
	dst := "https://new.example"
	p := newZipFixture(portableFixture(dst + "/api/assets/" + otherPage))
	f, size := p.open(t)
	_, _, err := readPortable(t.Context(), f, size, t.TempDir(), 1024, dst)
	if e, ok := err.(*apiError); !ok || e.status != 400 {
		t.Fatalf("error = %v", err)
	}
}

func TestPortableJSONBoundsNestedContentBeforeDecoding(t *testing.T) {
	// Neither child list alone is over the limit. Enforce the node count
	// across both before encoding/json allocates the editorNode arrays.
	children := strings.Repeat("{},", 74999) + "{}"
	raw := []byte(`{"content":[{"content":[` + children + `]},{"content":[` + children + `]}]}`)
	if validPortableJSON(raw, false) {
		t.Fatal("accepted 150,003 nodes")
	}
}

func TestReadPortableCaseAliasesAndHighlights(t *testing.T) {
	fixture := newZipFixture(bytes.Replace(portableFixture(), []byte(`"type":"paragraph"`), []byte(`"type":"paragraph","content":[{"type":"text","text":"高亮","marks":[{"type":"highlight","attrs":{"color":"green"}}]}]`), 1))
	alias := fixture.manifest.Assets[0]
	alias.ID = strings.ToUpper(alias.ID)
	alias.Path = "assets/" + alias.ID + ".png"
	fixture.files[alias.Path] = fixture.files[oldPath]
	fixture.manifest.Assets = append(fixture.manifest.Assets, alias)
	f, n := fixture.open(t)
	doc, assets, err := readPortable(t.Context(), f, n, t.TempDir(), 1024, importOrigin)
	if err != nil || len(assets) != 1 || !bytes.Contains(doc.raw, []byte(`"color":"green"`)) {
		t.Fatalf("lost style or duplicated asset: %v, %d", err, len(assets))
	}
	altered := []byte("x")
	alias.Size = int64(len(altered))
	alias.SHA256 = fmt.Sprintf("%x", sha256.Sum256(altered))
	fixture.files[alias.Path] = altered
	fixture.manifest.Assets[1] = alias
	f, n = fixture.open(t)
	if _, _, err := readPortable(t.Context(), f, n, t.TempDir(), 1024, importOrigin); err == nil {
		t.Fatal("accepted conflicting case aliases")
	}
}
