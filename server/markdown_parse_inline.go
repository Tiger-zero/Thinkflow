package server

import (
	"bufio"
	"bytes"
	"cmp"
	"html"
	"net/url"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/yuin/goldmark/ast"
	gfm "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/parser"
	goldhtml "github.com/yuin/goldmark/renderer/html"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
)

// Assign link targets before parsing inline references. The default HTML
// transformer drops unreferenced notes and duplicates their back links.
type markdownNotes struct {
	parser.BlockParser
	labels map[string]string
}

func (p *markdownNotes) Close(n ast.Node, _ text.Reader, _ parser.Context) {
	label := util.ToLinkReference(n.(*gfm.Footnote).Ref)
	if p.labels[label] == "" {
		p.labels[label] = uuid.NewString()
	}
	n.SetAttributeString("noteID", p.labels[label])
}

func (p *markdownNotes) Parse(_ ast.Node, reader text.Reader, _ parser.Context) ast.Node {
	line, _ := reader.PeekLine()
	if !bytes.HasPrefix(line, []byte("[^")) {
		return nil
	}
	end := bytes.IndexByte(line[:min(len(line), 1002)], ']')
	if end < 3 {
		return nil
	}
	id := p.labels[util.ToLinkReference(line[2:end])]
	if id == "" {
		return nil
	}
	reader.Advance(end + 1)
	link := gfm.NewFootnoteLink(0)
	link.SetAttributeString("noteID", id)
	return link
}

// Goldmark's writer handles backslash escapes and character references in
// one pass. Decode its output once to obtain plain, untrusted editor text.
func markdownString(raw []byte) string {
	if bytes.IndexByte(raw, '\\') < 0 && bytes.IndexByte(raw, '&') < 0 {
		return string(raw)
	}
	var b bytes.Buffer
	w := bufio.NewWriterSize(&b, min(len(raw), 4096))
	goldhtml.DefaultWriter.Write(w, raw)
	w.Flush()
	return html.UnescapeString(b.String())
}

// Reference definitions may point many labels at the same long destination.
func (m *markdownDecoder) destination(raw []byte) string {
	m.references += len(raw)
	if m.references > 16<<20 {
		m.err = fail(413, "Markdown 链接展开后过大。")
		return ""
	}
	return markdownString(raw)
}

func withMarkdownMark(marks []editorMark, kind string, attrs M) []editorMark {
	for _, mark := range marks {
		if mark.Type == kind {
			return marks
		}
	}
	return append(marks[:len(marks):len(marks)], editorMark{Type: kind, Attrs: attrs})
}

func markdownLinkOK(href string) bool {
	if !validDocumentLink(href) {
		return false
	}
	// net/url permits malformed escapes in a raw query and oversized ports;
	// both are rejected by the browser's editor.
	if _, err := url.PathUnescape(href); err != nil {
		return false
	}
	if u, err := url.Parse(href); err == nil && u.Port() != "" {
		_, err = strconv.ParseUint(u.Port(), 10, 16)
		return err == nil
	}
	return true
}

func (m *markdownDecoder) linked(marks []editorMark, href string, image bool) []editorMark {
	if !markdownLinkOK(href) {
		if !image {
			m.warn(mdLinkWarning)
		}
		return marks
	}
	if strings.HasPrefix(href, "/") || strings.HasPrefix(href, "#") {
		href = strings.ToLower(href)
	}
	return withMarkdownMark(marks, "link", M{"href": href})
}

func (m *markdownDecoder) label(n ast.Node) string {
	return portableText(editorNode{Content: m.inlines(n, nil, 0)})
}

func (m *markdownDecoder) inlines(n ast.Node, marks []editorMark, depth int) []editorNode {
	var result []editorNode
	for c := n.FirstChild(); c != nil && m.err == nil; c = c.NextSibling() {
		result = append(result, m.inline(c, marks, depth)...)
	}
	return result
}

func (m *markdownDecoder) inline(n ast.Node, marks []editorMark, depth int) []editorNode {
	m.count++
	if m.count > 300000 || depth > 70 {
		m.err = fail(413, "正文节点数量或层级不受支持。")
		return nil
	}
	var value string
	var hard bool
	switch v := n.(type) {
	case *gfm.FootnoteLink:
		id, _ := v.AttributeString("noteID")
		value = "※"
		marks = []editorMark{{Type: "link", Attrs: M{"href": "#b-" + portableString(id)}}}
	case *ast.Text:
		value = markdownString(v.Value(m.source))
		if v.SoftLineBreak() {
			if bytes.HasPrefix(bytes.TrimLeft(m.source[v.Segment.Stop:], " \t"), []byte("\r\n")) {
				value += "\r"
			}
			value += "\n"
		}
		hard = v.HardLineBreak()
	case *ast.String:
		value = string(v.Value)
	case *ast.CodeBlock, *ast.FencedCodeBlock:
		// Code in a footnote is literal, including empty lines.
		raw := strings.TrimSuffix(lineEndings.Replace(string(n.Lines().Value(m.source))), "\n")
		var lines []editorNode
		first := true
		for line := range strings.SplitSeq(raw, "\n") {
			if !first {
				lines = append(lines, editorNode{Type: "hardBreak"})
			}
			first = false
			if line != "" {
				lines = append(lines, editorNode{Type: "text", Text: line})
			}
		}
		return lines
	case *ast.HTMLBlock, *ast.RawHTML:
		m.warn(mdHTMLWarning)
		return nil
	case *ast.Emphasis:
		kind := "italic"
		if v.Level == 2 {
			kind = "bold"
		}
		return m.inlines(v, withMarkdownMark(marks, kind, nil), depth+1)
	case *gfm.Strikethrough:
		return m.inlines(v, withMarkdownMark(marks, "strike", nil), depth+1)
	case *ast.CodeSpan:
		if len(marks) > 0 {
			m.warn(mdCodeWarning)
		}
		var b strings.Builder
		for c := n.FirstChild(); c != nil; c = c.NextSibling() {
			b.Write(c.(*ast.Text).Value(m.source))
		}
		value = singleLine.Replace(b.String())
		for parent := v.Parent(); parent != nil; parent = parent.Parent() {
			if parent.Kind() == gfm.KindTableCell {
				value = strings.ReplaceAll(value, "\\|", "|")
				break
			}
		}
		marks = []editorMark{{Type: "code"}}
	case *ast.Link:
		return m.inlines(v, m.linked(marks, m.destination(v.Destination), false), depth+1)
	case *ast.Image:
		href := m.destination(v.Destination)
		marks = m.linked(marks, href, true)
		m.warn(mdImageWarning)
		value = cmp.Or(portableText(editorNode{Content: m.inlines(v, nil, depth+1)}), href, "图片")
	case *ast.AutoLink:
		href := string(v.URL(m.source))
		value = string(v.Label(m.source))
		if strings.HasPrefix(value, `https\://`) || strings.HasPrefix(value, `http\://`) || strings.HasPrefix(value, `www\.`) || (v.AutoLinkType == ast.AutoLinkEmail && strings.Contains(value, `\@`)) {
			value = markdownString(v.Label(m.source))
			href = value
			if strings.HasPrefix(value, "www.") {
				href = "http://" + value
			}
		}
		if v.AutoLinkType == ast.AutoLinkEmail && !strings.HasPrefix(href, "mailto:") {
			href = "mailto:" + href
		}
		marks = m.linked(marks, href, false)
	default:
		// A complex footnote can contain nested blocks such as lists and
		// quotes. Flatten their children as in the local preview.
		return m.inlines(v, marks, depth+1)
	}
	var out []editorNode
	if value != "" {
		for _, mark := range marks {
			if mark.Type == "link" {
				m.expanded += len(portableString(mark.Attrs["href"]))
				if m.expanded > 16<<20 {
					m.err = fail(413, "Markdown 链接展开后过大。")
					return nil
				}
			}
		}
		out = []editorNode{{Type: "text", Text: value, Marks: append([]editorMark(nil), marks...)}}
	}
	if hard {
		out = append(out, editorNode{Type: "hardBreak"})
	}
	return out
}
