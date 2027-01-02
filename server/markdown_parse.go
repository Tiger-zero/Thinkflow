package server

import (
	"bytes"
	"context"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	gfm "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
)

const (
	mdHTMLWarning  = "原始 HTML 标签已忽略。"
	mdLinkWarning  = "相对或不支持的链接保留了标签文字，未导入目标。"
	mdImageWarning = "非本库图片或嵌套行内图片已转为文字或链接。导入本应用的图文 ZIP 可保留附件。"
	mdCodeWarning  = "行内代码已保留，代码上的其他格式或链接已移除。"
)

func markdownAnchorID(line []byte) string {
	const prefix, suffix = `<a id="b-`, `"></a>`
	if len(line) != len(prefix)+36+len(suffix) ||
		!bytes.EqualFold(line[:len(prefix)], []byte(prefix)) ||
		!bytes.EqualFold(line[len(line)-len(suffix):], []byte(suffix)) {
		return ""
	}
	id := string(line[len(prefix) : len(prefix)+36])
	if !validUUID(id) {
		return ""
	}
	return strings.ToLower(id)
}

// Exports put each anchor on its own line followed by a blank line. Let
// Goldmark handle every other context, including paragraphs and code.
type markdownAnchorParser struct{ parser.BlockParser }

func (markdownAnchorParser) CanInterruptParagraph() bool { return false }

func (markdownAnchorParser) Open(parent ast.Node, r text.Reader, _ parser.Context) (ast.Node, parser.State) {
	if parent.Kind() != ast.KindDocument {
		return nil, parser.NoChildren
	}
	line, seg := r.PeekLine()
	tail := r.Source()[seg.Stop:]
	if !bytes.HasPrefix(tail, []byte("\n")) && !bytes.HasPrefix(tail, []byte("\r\n")) {
		return nil, parser.NoChildren
	}
	id := markdownAnchorID(bytes.Trim(line, " \t\r\n"))
	if id == "" {
		return nil, parser.NoChildren
	}
	n := ast.NewHTMLBlock(ast.HTMLBlockType7)
	n.SetAttributeString("thinkflowAnchor", id)
	n.Lines().Append(seg)
	r.AdvanceToEOL()
	return n, parser.NoChildren
}

// The offline writer escapes the punctuation in bare URLs and emails.
// Match these before emphasis parsing splits paths containing underscores.
// Goldmark's default URL patterns stop at the first non-ASCII character.
const markdownDomain = `[\pL\pN_-]+(?:\.[\pL\pN_-]+)+[^\s<>*|\x60]*`

var markdownLinks = extension.NewLinkify(
	extension.WithLinkifyAllowedProtocols([]string{"http:", "https:", `http\:`, `https\:`, `www\.`}),
	extension.WithLinkifyURLRegexp(regexp.MustCompile(`^(?:https?\\?://|www\\\.)`+markdownDomain)),
	extension.WithLinkifyWWWRegexp(regexp.MustCompile(`^www\.`+markdownDomain)),
	extension.WithLinkifyEmailRegexp(regexp.MustCompile(`^[\w.+-]+\\?@[\w-]+(?:\.[\w-]+)+`)),
)

type markdownDecoder struct {
	source                                     []byte
	warnings                                   []string
	anchors                                    map[string]string
	notes                                      []editorNode
	count, blocks, references, expanded, cells int
	err                                        error
}

func decodeMarkdown(ctx context.Context, input []byte) (editorNode, []string, error) {
	if err := ctx.Err(); err != nil {
		return editorNode{}, nil, err
	}
	if len(input) > maxMarkdownSize {
		return editorNode{}, nil, fail(413, "Markdown 超过 8 MiB。")
	}
	if !utf8.Valid(input) || bytes.IndexByte(input, 0) >= 0 {
		return editorNode{}, nil, fail(400, "请使用不含空字符的 UTF-8 Markdown。")
	}
	input = bytes.TrimPrefix(input, []byte("\ufeff"))
	if bytes.Count(input, []byte("\r")) != bytes.Count(input, []byte("\r\n")) {
		input = bytes.Clone(input)
		for i, b := range input {
			if b == '\r' && (i+1 == len(input) || input[i+1] != '\n') {
				input[i] = '\n'
			}
		}
	}
	if err := checkMarkdownInput(input); err != nil {
		return editorNode{}, nil, err
	}
	m := markdownDecoder{source: input, anchors: map[string]string{}}
	notes := &markdownNotes{BlockParser: extension.NewFootnoteBlockParser(), labels: map[string]string{}}
	// Use the GFM extensions with a bounded table transformer.
	engine := goldmark.New(goldmark.WithExtensions(markdownLinks, extension.TaskList, extension.Strikethrough),
		goldmark.WithParserOptions(
			parser.WithBlockParsers(
				util.Prioritized(markdownAnchorParser{parser.NewHTMLBlockParser()}, 899),
				util.Prioritized(notes, 999)),
			parser.WithInlineParsers(util.Prioritized(notes, 101)),
			parser.WithParagraphTransformers(util.Prioritized(&m, 200))))
	tree := engine.Parser().Parse(text.NewReader(input))
	if err := ctx.Err(); err != nil {
		return editorNode{}, nil, err
	}
	root := editorNode{Type: "doc"}
	pending := ""
	appendBlocks := func(nodes []editorNode) {
		if pending != "" && len(nodes) > 0 {
			if _, exists := m.anchors[pending]; exists {
				m.anchors[pending] = ""
				m.warn("文中有重复的块锚点，无法确定目标，已保留原链接。")
			} else {
				m.anchors[pending] = portableString(nodes[0].Attrs["id"])
			}
		}
		pending = ""
		root.Content = append(root.Content, nodes...)
	}
	empty := func() {
		if pending != "" {
			appendBlocks([]editorNode{m.newBlock("paragraph", nil, nil)})
		}
	}
	for child := tree.FirstChild(); child != nil && m.err == nil; child = child.NextSibling() {
		if err := ctx.Err(); err != nil {
			return editorNode{}, nil, err
		}
		if id, ok := child.AttributeString("thinkflowAnchor"); ok {
			empty()
			pending = portableString(id)
			continue
		}
		if p, ok := child.(*ast.Paragraph); ok && p.ChildCount() == 2 && p.FirstChild().Kind() == ast.KindRawHTML && p.LastChild().Kind() == ast.KindRawHTML {
			if id := markdownAnchorID(bytes.TrimSpace(child.Lines().Value(input))); id != "" {
				empty()
				pending = id
				continue
			}
		}
		if markdownTOC(child, input) {
			appendBlocks([]editorNode{m.newBlock("tableOfContents", nil, nil)})
		} else {
			appendBlocks(m.block(child, 0))
		}
	}
	empty()
	root.Content = append(root.Content, m.notes...)
	if m.err != nil {
		return editorNode{}, nil, m.err
	}
	if len(root.Content) == 0 {
		root.Content = []editorNode{m.newBlock("paragraph", nil, nil)}
	}
	m.count = 0
	m.relink(root)
	if m.err != nil {
		return editorNode{}, nil, m.err
	}
	return root, m.warnings, ctx.Err()
}

// Goldmark can split [toc] into several Text nodes. Check the source
// segment directly (without copying the paragraph) so escaped prose and
// links to a reference named "toc" remain ordinary paragraphs.
func markdownTOC(n ast.Node, input []byte) bool {
	if n.Kind() != ast.KindParagraph || n.Lines().Len() != 1 || n.FirstChild() == nil || n.FirstChild().Kind() != ast.KindText {
		return false
	}
	line := n.Lines().At(0)
	return bytes.EqualFold(bytes.TrimSpace(line.Value(input)), []byte("[toc]"))
}

func (m *markdownDecoder) relink(n editorNode) {
	if m.err != nil {
		return
	}
	m.count++
	if m.count > 150000 {
		m.err = fail(413, "正文节点数量过多。")
		return
	}
	for i, mark := range n.Marks {
		if target, ok := strings.CutPrefix(portableString(mark.Attrs["href"]), "#b-"); ok {
			if mapped, exists := m.anchors[target]; exists {
				if mapped != "" {
					n.Marks[i].Attrs = M{"href": "#b-" + mapped}
				}
			} else {
				m.warn("文中有未找到目标的块定位链接。")
			}
		}
	}
	for _, child := range n.Content {
		m.relink(child)
	}
}

func (m *markdownDecoder) warn(s string) {
	if !slices.Contains(m.warnings, s) {
		m.warnings = append(m.warnings, s)
	}
}

func (m *markdownDecoder) newBlock(typ string, attrs M, content []editorNode) editorNode {
	m.blocks++
	if m.blocks > 50000 {
		m.err = fail(413, "正文超过 50000 个块。")
	}
	if attrs == nil {
		attrs = M{}
	}
	attrs["id"] = uuid.NewString()
	return editorNode{Type: typ, Attrs: attrs, Content: content}
}

func (m *markdownDecoder) children(parent ast.Node, depth int) []editorNode {
	var result []editorNode
	for c := parent.FirstChild(); c != nil && m.err == nil; c = c.NextSibling() {
		result = append(result, m.block(c, depth)...)
	}
	return result
}

func (m *markdownDecoder) block(n ast.Node, depth int) []editorNode {
	if depth > 70 {
		m.err = fail(413, "正文层级过深。")
		return nil
	}
	var result editorNode
	switch v := n.(type) {
	case *ast.Paragraph, *ast.TextBlock:
		return m.paragraph(n)
	case *ast.Heading:
		result = m.newBlock("heading", M{"level": float64(v.Level)}, m.inlines(v, nil, 0))
	case *ast.ThematicBreak:
		result = m.newBlock("horizontalRule", nil, nil)
	case *ast.CodeBlock, *ast.FencedCodeBlock:
		var language any
		if f, ok := n.(*ast.FencedCodeBlock); ok {
			if lang := f.Language(m.source); len(lang) > 0 {
				language = markdownString(lang)
			}
		}
		var content []editorNode
		if value := strings.TrimSuffix(strings.TrimSuffix(string(n.Lines().Value(m.source)), "\n"), "\r"); value != "" {
			content = []editorNode{{Type: "text", Text: value}}
		}
		result = m.newBlock("codeBlock", M{"language": language}, content)
	case *ast.Blockquote:
		content := m.children(n, depth+1)
		if len(content) == 0 {
			content = []editorNode{m.newBlock("paragraph", nil, nil)}
		}
		result = m.newBlock("blockquote", nil, content)
	case *ast.List:
		return m.list(v, depth)
	case *gfm.Table:
		result = m.table(v)
	case *ast.HTMLBlock:
		m.warn(mdHTMLWarning)
		return nil
	case *ast.LinkReferenceDefinition:
		return nil
	case *gfm.Footnote:
		m.note(v)
		return nil
	default:
		m.warn("以下 Markdown 扩展已降级或省略：" + n.Kind().String())
		return m.children(n, depth+1)
	}
	return []editorNode{result}
}

func (m *markdownDecoder) list(n *ast.List, depth int) []editorNode {
	var lists []editorNode
	index := 0
	for item := n.FirstChild(); item != nil && m.err == nil; item = item.NextSibling() {
		var attrs, itemAttrs M
		kind, itemKind := "bulletList", "listItem"
		var task *gfm.TaskCheckBox
		if first := item.FirstChild(); first != nil {
			task, _ = first.FirstChild().(*gfm.TaskCheckBox)
			if task != nil {
				// GFM requires whitespace and content after the checkbox.
				end := task.Pos() + 3
				if end > len(m.source) || task.Pos() < 0 {
					m.err = fail(400, "无效的待办项。")
					return nil
				}
				if task.NextSibling() == nil || end == len(m.source) || !util.IsSpace(m.source[end]) {
					first.ReplaceChild(first, task, ast.NewTextSegment(text.NewSegment(task.Pos(), end)))
					task = nil
				}
			}
		}
		if task != nil {
			kind, itemKind = "taskList", "taskItem"
			itemAttrs = M{"checked": task.IsChecked}
		} else if n.IsOrdered() {
			kind = "orderedList"
			attrs = M{"start": n.Start + index}
		}
		if len(lists) == 0 || lists[len(lists)-1].Type != kind {
			lists = append(lists, m.newBlock(kind, attrs, nil))
		}
		content := m.children(item, depth+2)
		if len(content) == 0 || content[0].Type != "paragraph" {
			content = append([]editorNode{m.newBlock("paragraph", nil, nil)}, content...)
		}
		list := &lists[len(lists)-1]
		list.Content = append(list.Content, m.newBlock(itemKind, itemAttrs, content))
		index++
	}
	return lists
}

func (m *markdownDecoder) paragraph(n ast.Node) []editorNode {
	var blocks, runs []editorNode
	flush := func() {
		blocks = append(blocks, m.newBlock("paragraph", nil, runs))
		runs = nil
	}
	for c := n.FirstChild(); c != nil && m.err == nil; c = c.NextSibling() {
		if image, ok := c.(*ast.Image); ok {
			if id, ok := localMarkdownAsset(image.Destination); ok {
				if len(runs) > 0 {
					flush()
				}
				var title any
				if len(image.Title) > 0 {
					title = m.destination(image.Title)
				}
				attrs := M{"assetId": id, "src": "/api/assets/" + id, "alt": m.label(image), "title": title}
				blocks = append(blocks, m.newBlock("image", attrs, nil))
				continue
			}
		}
		if link, ok := c.(*ast.Link); ok && n.ChildCount() == 1 {
			if id, ok := localMarkdownAsset(link.Destination); ok {
				name := m.label(link)
				if name == "" {
					name = "附件"
				}
				blocks = append(blocks, m.newBlock("attachment", M{"assetId": id, "name": name}, nil))
				continue
			}
		}
		runs = append(runs, m.inline(c, nil, 0)...)
	}
	if len(runs) > 0 || len(blocks) == 0 {
		flush()
	}
	return blocks
}

func localMarkdownAsset(raw []byte) (string, bool) {
	if len(raw) != len("/api/assets/")+36 {
		return "", false
	}
	id, ok := strings.CutPrefix(string(raw), "/api/assets/")
	return id, ok && validUUID(id)
}

// Footnotes live at the document end, including unused definitions. Each
// occurrence is a plain link to its note block, as in the live editor.
func (m *markdownDecoder) note(def *gfm.Footnote) {
	var lines []editorNode
	for part := def.FirstChild(); part != nil && m.err == nil; part = part.NextSibling() {
		if len(lines) != 0 {
			lines = append(lines, editorNode{Type: "hardBreak"})
		}
		if part.Kind() != ast.KindParagraph {
			m.warn("脚注中的复杂块已保留为文字。")
		}
		lines = append(lines, m.inline(part, nil, 0)...)
	}
	n := m.newBlock("footnote", nil, lines)
	key, _ := def.AttributeString("noteID")
	id := portableString(key)
	if _, used := m.anchors[id]; used {
		m.warn("相同编号的多条脚注仅引用第一条，其他说明保留为未引用。")
	} else {
		n.Attrs["id"] = id
		m.anchors[id] = id
	}
	m.notes = append(m.notes, n)
}
