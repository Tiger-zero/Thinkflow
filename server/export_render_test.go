package server

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func renderTestDocument(t *testing.T, content string) (string, string, []string) {
	t.Helper()
	var doc editorNode
	if err := json.Unmarshal([]byte(`{"type":"doc","content":`+content+`}`), &doc); err != nil {
		t.Fatal(err)
	}
	r := portableRenderer{left: maxPortableSize, asset: func(n editorNode) string {
		return "assets/abc.bin"
	}, link: func(url string) string {
		if url == "/page" {
			return "#b-87059cb0-9cc2-44e0-93e4-6a0931e407bf"
		}
		if strings.HasPrefix(url, "https://") {
			return url
		}
		return ""
	}}
	md, html, warnings, err := r.renderPortable(doc, "手册</title><script>")
	if err != nil {
		t.Fatal(err)
	}
	return string(md), string(html), warnings
}

func assertRendered(t *testing.T, output string, fragments ...string) {
	t.Helper()
	for _, s := range fragments {
		if !strings.Contains(output, s) {
			t.Errorf("missing %q in %.1800s", s, output)
		}
	}
}

func TestPortableEscapesTextAndPreservesTargets(t *testing.T) {
	md, page, warnings := renderTestDocument(t, `[
		{"type":"heading","attrs":{"id":"87059cb0-9cc2-44e0-93e4-6a0931e407bf","level":2},"content":[{"type":"text","text":"开篇"}]},
		{"type":"paragraph","content":[
			{"type":"text","text":"目录","marks":[{"type":"link","attrs":{"href":"/page"}}]},
			{"type":"text","text":"<script>","marks":[{"type":"link","attrs":{"href":"javascript:bad"}}]},
			{"type":"text","text":"外站","marks":[{"type":"link","attrs":{"href":"https://a.test/)\"<x>&x=2"}}]},
			{"type":"text","text":"[注入](bad)","marks":[{"type":"underline"}]},
			{"type":"text","text":"下划线","marks":[{"type":"underline"}]}
		]},
		{"type":"image","attrs":{"alt":"说明\" onerror=\"bad","title":"图一"}},
		{"type":"attachment","attrs":{"name":"文件].pdf"}}
	]`)
	assertRendered(t, page, "default-src 'none'", "<title>手册&lt;/title&gt;&lt;script&gt;</title>",
		`<h2 id="b-87059cb0-9cc2-44e0-93e4-6a0931e407bf">开篇`, `href="#b-87059cb0-9cc2-44e0-93e4-6a0931e407bf"`,
		`loading="lazy" src="assets/abc.bin"`, `download="文件].pdf"`, `<u>下划线</u>`)
	assertRendered(t, md, `<a id="b-87059cb0-9cc2-44e0-93e4-6a0931e407bf"></a>`, "## 开篇",
		"[目录](#b-87059cb0-9cc2-44e0-93e4-6a0931e407bf)", `(assets/abc.bin "图一")`, `[文件\].pdf](assets/abc.bin)`)
	for _, unsafe := range []string{"<script>", "javascript:bad", `<x>`} {
		if strings.Contains(page, unsafe) || strings.Contains(md, unsafe) {
			t.Errorf("unescaped %s", unsafe)
		}
	}
	if strings.Contains(page, `" onerror="`) || strings.Contains(md, "[注入](bad)") || strings.Contains(md, "https://a.test/)") {
		t.Error("unescaped attribute or link syntax")
	}
	if !slices.Equal(warnings, []string{"Markdown 未保留格式：underline"}) {
		t.Fatalf("warnings = %v", warnings)
	}
}

func TestPortableListsQuotesAndCode(t *testing.T) {
	md, page, _ := renderTestDocument(t, `[
		{"type":"blockquote","content":[
			{"type":"orderedList","attrs":{"start":3},"content":[{"type":"listItem","content":[
				{"type":"paragraph","content":[{"type":"text","text":"序号","marks":[{"type":"bold"}]},{"type":"hardBreak"},{"type":"text","text":"换行"}]},
				{"type":"taskList","content":[{"type":"taskItem","attrs":{"checked":true},"content":[{"type":"paragraph","content":[{"type":"text","text":"完成","marks":[{"type":"strike"}]}]}]}]}
			]}]}
		]},
		{"type":"horizontalRule"},
		{"type":"paragraph","content":[{"type":"text","text":"a\u0060b","marks":[{"type":"code"}]}]},
		{"type":"codeBlock","attrs":{"language":"go"},"content":[{"type":"text","text":"<tag>\n\u0060\u0060\u0060\n结束"}]},
		{"type":"codeBlock","attrs":{"language":"go\n\u0060\u0060\u0060\n<script>"}}
	]`)
	assertRendered(t, md, "> 3. **序号**", ">    换行", ">    - [x] ~~完成~~", "``a`b``", "````go\n<tag>\n```\n结束\n````")
	assertRendered(t, page, `<blockquote><ol start="3">`, "<strong>序号</strong><br>换行", "☑ ", "<del>完成</del>", "<hr", "<pre><code>&lt;tag&gt;")
	if strings.Contains(md, "<script>") {
		t.Error("code language broke out of its fence")
	}
}

func TestPortableTableWarnsWhenFlatteningCells(t *testing.T) {
	md, page, warnings := renderTestDocument(t, `[
		{"type":"table","content":[
			{"type":"tableRow","content":[{"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":"表|头","marks":[{"type":"italic"}]}]}]}]},
			{"type":"tableRow","content":[{"type":"tableCell","attrs":{"colspan":2},"content":[
				{"type":"paragraph","content":[{"type":"text","text":"一"}]},
				{"type":"paragraph","content":[{"type":"text","text":"二"}]}
			]}]}
		]}
	]`)
	assertRendered(t, md, "| *表\\|头* |  |\n| --- | --- |", "| 一 二 |  |")
	assertRendered(t, page, "<em>表|头</em>", `colspan="2" rowspan="1"><p>一</p><p>二</p>`)
	for _, want := range []string{"GFM 表格将首行作为表头，其他行作为正文。", "复杂表格单元格在 Markdown 中已展平。"} {
		if !slices.Contains(warnings, want) {
			t.Errorf("missing warning %s in %v", want, warnings)
		}
	}
}

func TestPortableInlineSpacingAndCodeLineEndings(t *testing.T) {
	md, _, _ := renderTestDocument(t, `[
		{"type":"paragraph","content":[
			{"type":"text","text":" 重点 ","marks":[{"type":"bold"}]},
			{"type":"text","text":"内容"}
		]},
		{"type":"codeBlock","attrs":{"language":"C++"},"content":[{"type":"text","text":"首行\r\n末行"}]},
		{"type":"image","attrs":{"alt":"说明","title":"文件夹\\"}}
	]`)
	assertRendered(t, md, "**&#32;重点&#32;**&#20869;容", "```C++\n首行\n末行\n```", `"文件夹\\")`)
}

func TestPortableRejectsOverBudgetPrefixExpansion(t *testing.T) {
	sample := editorNode{Type: "codeBlock", Content: []editorNode{{Type: "text", Text: strings.Repeat("\n", 16)}}}
	for range 10 {
		sample = editorNode{Type: "blockquote", Content: []editorNode{sample}}
	}
	r := portableRenderer{left: 256}
	r.blocks([]editorNode{sample}, "", true)
	if e, ok := r.err.(*apiError); !ok || e.status != 413 || r.buf.Len() > 256 {
		t.Fatalf("prefix expansion wrote %d bytes, err=%v", r.buf.Len(), r.err)
	}
}

func TestPortableEditorBlocks(t *testing.T) {
	md, page, warnings := renderTestDocument(t, `[
		{"type":"tableOfContents","attrs":{"id":"008d268a-1111-4111-8111-000000000001"}},
		{"type":"heading","attrs":{"level":2,"id":"008d268a-1111-4111-8111-000000000002"},"content":[{"type":"text","text":"<操作>"}]},
		{"type":"paragraph","content":[
			{"type":"text","text":"注意","marks":[{"type":"highlight","attrs":{"color":"blue"}}]},
			{"type":"text","text":"※※","marks":[{"type":"link","attrs":{"href":"#b-008d268a-1111-4111-8111-000000000003"}}]}
		]},
		{"type":"taskList","content":[{"type":"taskItem","attrs":{"checked":false,"taskState":"doing","taskDate":"2026-09-18"},"content":[{"type":"paragraph","content":[{"type":"text","text":"撰写"}]}]}]},
		{"type":"footnote","attrs":{"id":"008d268a-1111-4111-8111-000000000003"},"content":[{"type":"text","text":"说明"}]}
	]`)
	assertRendered(t, md, "[toc]", "注意[^1][^1]", "[^1]: 说明", "- [ ] 【进行中 · 2026-09-18】 撰写")
	assertRendered(t, page, `aria-label="页面目录"`, `<a href="#b-008d268a-1111-4111-8111-000000000002">&lt;操作&gt;</a>`, `<mark style="background:#cee8ff">注意</mark>`, `<sup id="note-1-2">`, `<a href="#note-1-2">↩2</a>`, "◐ 进行中 2026-09-18")
	if !slices.Equal(warnings, []string{"Markdown 未保留格式：highlight"}) {
		t.Fatal(warnings)
	}
}

func TestPortableTableSpans(t *testing.T) {
	md, page, warnings := renderTestDocument(t, `[
        {"type":"table","content":[
          {"type":"tableRow","content":[
            {"type":"tableHeader","attrs":{"rowspan":2,"colwidth":[80]},"content":[{"type":"paragraph","content":[{"type":"text","text":"甲"}]}]},
            {"type":"tableHeader","attrs":{"colspan":2,"colwidth":[0,120]},"content":[{"type":"paragraph","content":[{"type":"text","text":"乙"}]}]}
          ]},
          {"type":"tableRow","content":[{"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":"丙"}]}]}]}
        ]}
    ]`)
	assertRendered(t, md, "| 甲 | 乙 |  |\n| --- | --- | --- |\n|  | 丙 |  |")
	assertRendered(t, page, `<colgroup><col style="width:80px"><col><col style="width:120px"></colgroup>`, `rowspan="2"`)
	if !slices.Equal(warnings, []string{"Markdown 已展平合并单元格，文字保留在左上角。", "Markdown 不保留表格列宽。"}) {
		t.Errorf("warnings = %v", warnings)
	}
	var r portableRenderer
	r.table(editorNode{Content: []editorNode{{Content: []editorNode{{Type: "tableHeader", Attrs: M{"colspan": float64(10000000)}}}}}}, "")
	if r.err == nil {
		t.Error("accepted oversized table")
	}
}

func TestPortableNestedBlockLinks(t *testing.T) {
	nested := "#b-" + strings.ToUpper(oldBlock)
	m := portableManifest{PageID: oldPage, Origin: importOrigin}
	root := editorNode{Type: "doc", Content: []editorNode{
		{Type: "blockquote", Content: []editorNode{
			{Type: "paragraph", Attrs: M{"id": oldBlock}, Content: []editorNode{
				{Type: "text", Text: "跳转", Marks: []editorMark{{Type: "link", Attrs: M{"href": nested}}}},
			}},
		}},
	}}
	r := portableRenderer{left: maxPortableSize}
	r.resolveLinks(root, &m, map[string]string{})
	md, page, warnings, err := r.renderPortable(root, "文档")
	if err != nil {
		t.Fatal(err)
	}
	assertRendered(t, string(md), "[跳转]("+importOrigin+"/p/"+oldPage+nested+")")
	assertRendered(t, string(page), `<a href="#b-`+oldBlock+`">跳转</a>`)
	if len(m.ExternalLinks) != 0 || !slices.Equal(warnings, []string{"Markdown 只保留顶层块定位。嵌套块链接仍指向原页，需要访问原服务器。"}) {
		t.Fatalf("external = %v, warnings = %v", m.ExternalLinks, warnings)
	}
}
