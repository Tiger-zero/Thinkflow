package server

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
)

func parsedMarkdown(t *testing.T, input string, want ...string) ([]editorNode, []string) {
	t.Helper()
	doc, preview, err := parseMarkdown(t.Context(), []byte(input))
	if err != nil {
		t.Fatal(err)
	}
	var root editorNode
	if err := json.Unmarshal(doc.raw, &root); err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, n := range root.Content {
		got = append(got, n.Type)
	}
	if !slices.Equal(got, want) {
		t.Fatalf("blocks = %v, want %v: %s", got, want, doc.raw)
	}
	if _, err := inspectDocument(doc.raw, false); err != nil {
		t.Fatal(err)
	}
	return root.Content, preview.Warnings
}

func TestParseMarkdownBlocksAndTasks(t *testing.T) {
	md := "\ufeff## 电控盒安装\n\n**安装**与[参考书](https://example.org/book)\n\n- [x] 已核对\n- [ ] 待检查\n- 普通\n  - 子项\n\n> 引用\n\n3. 首项\n4. 后项\n\n| 机型 | 部件 |\n|---|---|\n| A | 风管 |\n\n```ts 注释\nconst count = 2\n```\n\n<script>alert(1)</script>\n\n---"
	c, warnings := parsedMarkdown(t, md, "heading", "paragraph", "taskList", "bulletList", "blockquote", "orderedList", "table", "codeBlock", "horizontalRule")
	if c[0].Attrs["level"] != float64(2) || c[1].Content[0].Marks[0].Type != "bold" || c[2].Content[0].Attrs["checked"] != true || c[2].Content[1].Attrs["checked"] != false ||
		c[3].Content[0].Content[1].Type != "bulletList" || c[5].Attrs["start"] != float64(3) || c[6].Content[0].Content[0].Type != "tableHeader" ||
		c[6].Content[1].Content[0].Type != "tableCell" || c[7].Attrs["language"] != "ts" || portableText(c[7]) != "const count = 2" {
		t.Fatalf("unexpected blocks: %#v", c)
	}
	if !slices.Equal(warnings, []string{"原始 HTML 标签已忽略。"}) {
		t.Fatal(warnings)
	}
}

func TestParseMarkdownBadgeReferencesAndIgnoredHTML(t *testing.T) {
	input := strings.Join([]string{"# 构建", "[![Build](https://example.org/status.png)](https://example.org/build)", "[**![中文][logo]**][report]",
		"[logo]: https://example.org/logo.png\n[report]: https://example.org/report", "> <script>omit()</script>", "> [hidden]: https://example.org/secret",
		"无效目标 [标签](#b-d) 和 [网页](https://[])", "结尾"}, "\n\n")
	c, w := parsedMarkdown(t, input, "heading", "paragraph", "paragraph", "blockquote", "blockquote", "paragraph", "paragraph")
	badge, formatted := c[1].Content[0], c[2].Content[0]
	if badge.Text != "Build" || len(badge.Marks) != 1 || badge.Marks[0].Attrs["href"] != "https://example.org/build" ||
		formatted.Text != "中文" || len(formatted.Marks) != 2 || formatted.Marks[0].Attrs["href"] != "https://example.org/report" || formatted.Marks[1].Type != "bold" {
		t.Fatalf("badges: %v %v", badge, formatted)
	}
	for _, q := range c[3:5] {
		if len(q.Content) != 1 || q.Content[0].Type != "paragraph" || portableText(q) != "" {
			t.Fatalf("quote: %v", q)
		}
	}
	if portableText(c[5]) != "无效目标 标签 和 网页" || !slices.Equal(w, []string{"非本库图片或嵌套行内图片已转为文字或链接。导入本应用的图文 ZIP 可保留附件。", "原始 HTML 标签已忽略。", "相对或不支持的链接保留了标签文字，未导入目标。"}) {
		t.Fatal(w, c[5])
	}
}

func TestParseMarkdownAnchorsAndAssets(t *testing.T) {
	const id = "aaa12345-6789-4abc-8def-123456789012"
	url := "/api/assets/" + id
	md := `<a id="b-` + id + `"></a>` + "\n\n# 标题\n\n[返回**标题**](#b-" + id + ")\n\n前![图][f]后\n\n[资料](" + url + ")\n\n[f]: " + url + " \"源文件\""
	c, w := parsedMarkdown(t, md, "heading", "paragraph", "paragraph", "image", "paragraph", "attachment")
	if len(w) > 0 || c[0].Attrs["id"] == id || len(c[1].Content) != 2 {
		t.Fatal(w, c)
	}
	for _, n := range c[1].Content {
		if n.Marks[0].Attrs["href"] != "#b-"+c[0].Attrs["id"].(string) {
			t.Fatal(n.Marks)
		}
	}
	if c[3].Attrs["assetId"] != id || c[3].Attrs["alt"] != "图" || c[3].Attrs["title"] != "源文件" || c[5].Attrs["name"] != "资料" || c[5].Attrs["assetId"] != id {
		t.Fatal(c)
	}
	_, w = parsedMarkdown(t, "[未找到](#b-"+id+")", "paragraph")
	if !slices.Equal(w, []string{"文中有未找到目标的块定位链接。"}) {
		t.Fatal(w)
	}
}

func TestParseMarkdownAnchorContext(t *testing.T) {
	const id = "aaa12345-6789-4abc-8def-123456789012"
	const tag = `<a id="b-` + id + `"></a>`
	const link = "\n\n[定位](#b-" + id + ")"
	for _, input := range []string{
		tag + "\n\n# 标题",
		tag + "\n# 标题",
		"  " + strings.ToUpper(tag) + "  \r\n\r\n# 标题",
	} {
		c, w := parsedMarkdown(t, input+link, "heading", "paragraph")
		if len(w) != 0 || c[1].Content[0].Marks[0].Attrs["href"] != "#b-"+c[0].Attrs["id"].(string) {
			t.Fatal(c, w)
		}
	}
	for _, input := range []string{
		"前\n" + tag, tag + "\n后", "> " + tag,
		strings.Replace(tag, id, "invalid", 1), tag + "行内",
	} {
		_, preview, err := parseMarkdown(t.Context(), []byte(input+"\n\n# 标题"+link))
		if err != nil || !slices.Equal(preview.Warnings, []string{mdHTMLWarning, "文中有未找到目标的块定位链接。"}) {
			t.Errorf("%q: %+v, %v", input, preview, err)
		}
	}
	c, w := parsedMarkdown(t, "~~~\n"+tag+"\n\n~~~\n\n    "+tag, "codeBlock", "codeBlock")
	if len(w) != 0 || portableText(c[0]) != tag+"\n" || portableText(c[1]) != tag {
		t.Fatal(c, w)
	}
}

func TestParseMarkdownInlineCodeEntitiesAndBreaks(t *testing.T) {
	c, w := parsedMarkdown(t, "**前 `M3` 后** 与 [`链接`](https://example.org)\n\n甲&amp;乙\\*&#x4e2d;\n软  \n硬\n\n~~删除~~ <b>文本</b>\n\n[错误](https://example.org/100%)", "paragraph", "paragraph", "paragraph", "paragraph")
	if portableText(c[0]) != "前 M3 后 与 链接" || c[0].Content[0].Marks[0].Type != "bold" || c[0].Content[1].Marks[0].Type != "code" || c[0].Content[2].Marks[0].Type != "bold" {
		t.Fatal(c[0])
	}
	if portableText(c[1]) != "甲&乙*中\n软\n硬" || c[1].Content[len(c[1].Content)-2].Type != "hardBreak" {
		t.Fatal(c[1])
	}
	if c[2].Content[0].Marks[0].Type != "strike" || portableText(c[2]) != "删除 文本" || len(c[3].Content[0].Marks) != 0 {
		t.Fatal(c)
	}
	if !slices.Equal(w, []string{"行内代码已保留，代码上的其他格式或链接已移除。", "原始 HTML 标签已忽略。", "相对或不支持的链接保留了标签文字，未导入目标。"}) {
		t.Fatal(w)
	}
	parsedMarkdown(t, "", "paragraph")
}

func TestParseMarkdownTableEscapesAndRaggedRows(t *testing.T) {
	c, _ := parsedMarkdown(t, "| 一 | 二 |\n| --- | --- |\n| `a\\|b` | **甲** | 三 |\n| 四 |", "table")
	rows := c[0].Content
	for _, r := range rows {
		if len(r.Content) != 3 {
			t.Fatalf("truncated columns: %v", r.Content)
		}
	}
	if rows[0].Content[2].Type != "tableHeader" || portableText(rows[1].Content[0]) != "a|b" || portableText(rows[1].Content[2]) != "三" || portableText(rows[2].Content[2]) != "" {
		t.Fatal(rows)
	}
}

func TestParseMarkdownLimits(t *testing.T) {
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, _, err := parseMarkdown(cancelled, []byte("已取消")); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	for name, b := range map[string]string{
		"utf8": "\xff", "nul": "空\x00值", "size": strings.Repeat("a", (8<<20)+1),
		"depth": strings.Repeat("> ", 72) + "正文", "table": strings.Repeat("a|", 300) + "\n" + strings.Repeat("-|", 300) + "\n" + strings.Repeat("a|\n", 100),
		"blocks": strings.Repeat("段\n\n", 50001),
	} {
		t.Run(name, func(t *testing.T) {
			if _, _, err := parseMarkdown(t.Context(), []byte(b)); err == nil {
				t.Fatal("accepted invalid document")
			}
		})
	}
}

func TestParseMarkdownInvalidURLsAndAutolinks(t *testing.T) {
	c, w := parsedMarkdown(t, "[错](https://x.io/?k=100%) [端口](https://example.org:65599) [错](mailto:x?body=%)\n\n<mail@example.com> www.example.org\n\n[跳转](https://x.io/a\\(b\\)?x=1&amp;y=2)", "paragraph", "paragraph", "paragraph")
	for _, n := range c[0].Content {
		if len(n.Marks) > 0 {
			t.Errorf("unexpected active target %v", n.Marks)
		}
	}
	if !slices.Equal(w, []string{mdLinkWarning}) {
		t.Error(w)
	}
	var links []string
	for _, p := range c[1:] {
		for _, n := range p.Content {
			for _, mark := range n.Marks {
				links = append(links, mark.Attrs["href"].(string))
			}
		}
	}
	if !slices.Equal(links, []string{"mailto:mail@example.com", "http://www.example.org", "https://x.io/a(b)?x=1&y=2"}) {
		t.Fatal(links)
	}
}

func TestParseMarkdownLiteralCheckboxAndUnusedFootnote(t *testing.T) {
	c, w := parsedMarkdown(t, "- [x]确认\n- [x] 确认\n- [ ]\n- 普通\n\n[^a]: 备注\n\n正文", "bulletList", "taskList", "bulletList", "paragraph", "footnote")
	if portableText(c[0]) != "[x]确认" || portableText(c[2]) != "[ ]普通" || portableText(c[4]) != "备注" || len(w) != 0 {
		t.Fatal(c, w)
	}
}

func TestParseMarkdownCRLFAndIndentedTable(t *testing.T) {
	c, _ := parsedMarkdown(t, "第一行\r\n第二行  \r\n第三行\r\n\r\n  | 标题 |\r\n  | ---- |\r\n  | 测试 |", "paragraph", "table")
	if portableText(c[0]) != "第一行\r\n第二行\n第三行" {
		t.Errorf("%q", portableText(c[0]))
	}
	for _, row := range c[1].Content {
		if len(row.Content) != 1 {
			t.Fatalf("added columns: %v", row)
		}
	}
}

func TestMarkdownBoundsBeforeGoldmark(t *testing.T) {
	for _, marker := range []string{"> ", "- ", "1. "} {
		if checkMarkdownInput([]byte(strings.Repeat(marker, 10000)+"过深")) == nil {
			t.Errorf("accepted %q", marker)
		}
	}
}

func TestMarkdownInputBoundaries(t *testing.T) {
	prefix := strings.Repeat(" \t>\t* +\t- 123456789) ", 14) // 70 mixed markers
	for _, tc := range []struct {
		name, input string
		reject      bool
	}{
		{"70 markers", prefix + "文", false},
		{"71 markers", "文\n" + prefix + "1.\t文", true},
		{"10-digit number", prefix + "1234567890. 文", false},
		{"literal", "文" + strings.Repeat(">", 71), false},
		{"split across lines", prefix + "\n> 文", false},
		{"line limit", strings.Repeat("\n", 300000), false},
		{"too many lines", strings.Repeat("\n", 300001), true},
		{"syntax limit", strings.Repeat("[", 600000), false},
		{"too much syntax", strings.Repeat("[", 600001), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := checkMarkdownInput([]byte(tc.input)); (err != nil) != tc.reject {
				t.Fatalf("reject = %v, got %v", tc.reject, err)
			}
		})
	}
}

func TestParseMarkdownFootnoteOrder(t *testing.T) {
	doc, preview, err := parseMarkdown(t.Context(), []byte("文章[^b]。\n\n[^a]: 资料\n\n中间\n\n[^b]: 注解"))
	if err != nil {
		t.Fatal(err)
	}
	if preview.Blocks != 4 || preview.Excerpt != "文章※。 中间 资料 注解" || len(preview.Warnings) != 0 {
		t.Fatalf("%+v %s", preview, doc.raw)
	}
}

func TestParseMarkdownHardBreakNodeLimit(t *testing.T) {
	// One source run produces a text node and a hard break. The final code
	// block and its text raise the total from 149,999 to 150,001 nodes.
	input := strings.Repeat("文  \n", 74998) + "结尾\n\n```\n内容\n```"
	_, _, err := parseMarkdown(t.Context(), []byte(input))
	if e, ok := err.(*apiError); !ok || e.status != 413 {
		t.Fatalf("over-budget Markdown returned %v", err)
	}
}

func TestParseMarkdownEditorBlocks(t *testing.T) {
	sample := "[toc]\n\n\\[toc]\n\n正文[^a]。\n\n[^a]: 安装**须知** `29℃`\n\n    ```txt\n    目标温度 26℃\n    ```"
	c, w := parsedMarkdown(t, sample, "tableOfContents", "paragraph", "paragraph", "footnote")
	if portableText(c[0]) != "[toc]" || portableText(c[1]) != "[toc]" || portableText(c[2]) != "正文※。" || portableText(c[3]) != "安装须知 29℃\n目标温度 26℃" || !slices.Equal(w, []string{"脚注中的复杂块已保留为文字。"}) {
		t.Fatalf("unexpected import %v %v", c, w)
	}
	if got := c[2].Content[1].Marks[0].Attrs["href"]; got != "#b-"+portableString(c[3].Attrs["id"]) {
		t.Fatalf("wrong footnote reference %q", got)
	}
}

func TestParseMarkdownEmptyAndDuplicateAnchors(t *testing.T) {
	tag := `<a id="b-` + oldBlock + `"></a>`
	second := `<a id="b-` + otherPage + `"></a>`
	source := tag + "\n\n" + second + "\n\n[跳转](#b-" + oldBlock + ")\n\n" + second + "\n"
	c, w := parsedMarkdown(t, source, "paragraph", "paragraph", "paragraph")
	if len(c[0].Content) != 0 || len(c[2].Content) != 0 || c[1].Content[0].Marks[0].Attrs["href"] != "#b-"+portableString(c[0].Attrs["id"]) || !slices.Equal(w, []string{"文中有重复的块锚点，无法确定目标，已保留原链接。"}) {
		t.Fatalf("unexpected anchors %v, %v", c, w)
	}
}

func TestParseMarkdownFootnoteNestedBlocks(t *testing.T) {
	sample := "[TOC]\n\n正文[^a]。\n\n[^a]: 首行\n\n    > 引用*文字*\n\n    - 甲\n    - 乙\n\n    ```\n    尾行\n    ```"
	c, w := parsedMarkdown(t, sample, "tableOfContents", "paragraph", "footnote")
	if portableText(c[2]) != "首行\n引用文字\n甲乙\n尾行" || !slices.Equal(w, []string{"脚注中的复杂块已保留为文字。"}) {
		t.Fatalf("unexpected imported note %q with warnings %v", portableText(c[2]), w)
	}
}
