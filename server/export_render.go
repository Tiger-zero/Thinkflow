package server

import (
	"bytes"
	"cmp"
	"html"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Both human-readable files are derived from the validated snapshot. The JSON
// remains authoritative for re-import. Asset paths and allowed URLs come from
// the exporter; escaping for each output format belongs here.
func renderPortable(root editorNode, title string, budget int, asset func(editorNode) string, link func(string) string) ([]byte, []byte, []string, error) {
	r := portableRenderer{asset: asset, link: link, left: budget}
	md := r.markdown(root)
	if r.err != nil {
		return nil, nil, nil, r.err
	}
	r.buf = bytes.Buffer{}
	r.add(offlineHead, html.EscapeString(title), offlineStyle, html.EscapeString(title), "</h1></header><main>")
	for _, n := range root.Content {
		r.htmlBlock(n)
	}
	r.add("</main></body></html>")
	if r.err != nil {
		return nil, nil, nil, r.err
	}
	return md, r.buf.Bytes(), r.warnings, nil
}

type portableRenderer struct {
	asset    func(editorNode) string
	link     func(string) string
	warnings []string
	buf      bytes.Buffer
	left     int
	err      error
}

// Enforce the budget as we go. A short document with deeply nested quotes
// and a multiline code sample can expand considerably when adding prefixes.
func (r *portableRenderer) add(parts ...string) {
	if r.err != nil {
		return
	}
	for _, part := range parts {
		if len(part) > r.left {
			r.err = fail(413, "图文包解压后超过 128 MiB。")
			return
		}
		r.left -= len(part)
		r.buf.WriteString(part)
	}
}

func (r *portableRenderer) warn(msg string) {
	if !slices.Contains(r.warnings, msg) {
		r.warnings = append(r.warnings, msg)
	}
}

func portableString(v any) string {
	s, _ := v.(string)
	return s
}

func portableNumber(v any) int {
	n, _ := v.(float64)
	// CommonMark accepts at most nine digits in an ordered list marker.
	if n >= 1 && n <= 999999999 {
		return int(n)
	}
	return 1
}

const offlineHead = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>`
const offlineStyle = `</title><style>body{max-width:54rem;margin:3rem auto;padding:0 1rem;line-height:1.8;font-family:system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}figure{margin:1rem 0}table{border-collapse:collapse}td,th{border:1px solid #aaa;padding:.3rem}pre{padding:1em;background:#f4f4f4;overflow:auto}blockquote{margin-left:0;border-left:3px solid #aaa;padding-left:1em}</style></head><body id="document"><header><h1>`

var offlineTags = map[string]string{
	"paragraph": "p", "blockquote": "blockquote", "bulletList": "ul", "taskList": "ul", "orderedList": "ol",
	"listItem": "li", "taskItem": "li", "table": "table", "tableRow": "tr", "tableCell": "td", "tableHeader": "th", "codeBlock": "pre",
	"bold": "strong", "italic": "em", "strike": "del", "underline": "u", "code": "code",
}

func (r *portableRenderer) htmlBlock(n editorNode) {
	if r.err != nil {
		return
	}
	esc := html.EscapeString
	id := ""
	if s := portableString(n.Attrs["id"]); validUUID(s) {
		id = ` id="b-` + s + `"`
	}
	tag, extra := offlineTags[n.Type], ""
	switch n.Type {
	case "text":
		s := esc(n.Text)
		for _, m := range n.Marks {
			if m.Type == "link" {
				if href := r.link(portableString(m.Attrs["href"])); href != "" {
					s = `<a href="` + esc(href) + `">` + s + "</a>"
				}
			} else if t := offlineTags[m.Type]; t != "" {
				s = "<" + t + ">" + s + "</" + t + ">"
			}
		}
		r.add(s)
		return
	case "heading":
		tag = "h" + strconv.Itoa(min(6, portableNumber(n.Attrs["level"])))
	case "hardBreak":
		r.add("<br>")
		return
	case "horizontalRule":
		r.add("<hr", id, ">")
		return
	case "orderedList":
		extra = ` start="` + strconv.Itoa(portableNumber(n.Attrs["start"])) + `"`
	case "tableCell", "tableHeader":
		extra = ` colspan="` + strconv.Itoa(portableNumber(n.Attrs["colspan"])) + `" rowspan="` + strconv.Itoa(portableNumber(n.Attrs["rowspan"])) + `"`
	case "image":
		r.add("<figure", id, `><img loading="lazy" src="`, esc(r.asset(n)), `" alt="`, esc(portableString(n.Attrs["alt"])), `"></figure>`)
		return
	case "attachment":
		name := esc(cmp.Or(portableString(n.Attrs["name"]), "附件"))
		r.add("<p", id, `><a download="`, name, `" href="`, esc(r.asset(n)), `">`, name, "</a></p>")
		return
	}
	r.add("<", tag, id, extra, ">")
	if n.Type == "codeBlock" {
		r.add("<code>")
	}
	if n.Type == "taskItem" {
		if n.Attrs["checked"] == true {
			r.add("☑ ")
		} else {
			r.add("☐ ")
		}
	}
	for _, child := range n.Content {
		r.htmlBlock(child)
	}
	if n.Type == "codeBlock" {
		r.add("</code>")
	}
	r.add("</", tag, ">")
}

var (
	mdEscape = strings.NewReplacer(
		"https://", `https\://`, "http://", `http\://`, "www.", `www\.`,
		"\\", "\\\\", "[", "\\[", "]", "\\]", "!", "\\!", "*", "\\*", "_", "\\_", "~", "\\~",
		"`", "\\`", "|", "\\|", "#", "\\#", "<", "&lt;", ">", "&gt;", "&", "&amp;", "\r", "&#13;", "\n", "&#10;",
	)
	mdDestination = strings.NewReplacer(
		"(", `\(`, ")", `\)`, "<", "&lt;", ">", "&gt;", `"`, "&quot;", "|", "&#124;", "&", "&amp;",
	)
	singleLine   = strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ")
	lineEndings  = strings.NewReplacer("\r\n", "\n", "\r", "\n")
	codeLanguage = regexp.MustCompile(`^[\pL\pN_.+#-]+$`)
)

// Escape leading punctuation that could turn a paragraph into a list or rule.
func mdText(s string) string {
	s = mdEscape.Replace(s)
	// Keep spaces inside emphasis delimiters and out of indented code.
	if strings.HasPrefix(s, " ") {
		s = "&#32;" + s[1:]
	}
	if strings.HasSuffix(s, " ") {
		s = s[:len(s)-1] + "&#32;"
	}
	if strings.HasPrefix(s, "-") || strings.HasPrefix(s, "+") || strings.HasPrefix(s, "=") {
		return "\\" + s
	}
	if i := strings.IndexAny(s, ".)"); i > 0 && i <= 9 && strings.Trim(s[:i], "0123456789") == "" {
		return s[:i] + "\\" + s[i:]
	}
	return s
}

func codeFence(text string, minimum int) string {
	run := 0
	for i := 0; i < len(text); i++ {
		if text[i] == '`' {
			run++
			minimum = max(minimum, run+1)
		} else {
			run = 0
		}
	}
	return strings.Repeat("`", minimum)
}

// CommonMark ignores emphasis around punctuation between letters (e.g.
// 甲**。**乙). Encode the adjacent letter as a character reference so the
// delimiter touches punctuation on both sides, without changing the text.
func emphasisEdge(n editorNode, start bool) bool {
	emphasis := false
	for _, m := range n.Marks {
		switch m.Type {
		case "link", "code":
			return false
		case "bold", "italic", "strike":
			emphasis = true
		}
	}
	if !emphasis {
		return false
	}
	c, _ := utf8.DecodeRuneInString(n.Text)
	if !start {
		c, _ = utf8.DecodeLastRuneInString(n.Text)
	}
	return unicode.IsPunct(c) || unicode.IsSymbol(c) || unicode.IsSpace(c)
}

func escapeNeighbor(s string, start bool) string {
	c, n := utf8.DecodeRuneInString(s)
	if !start {
		c, n = utf8.DecodeLastRuneInString(s)
	}
	if !unicode.IsLetter(c) && !unicode.IsNumber(c) {
		return s
	}
	ref := "&#" + strconv.Itoa(int(c)) + ";"
	if start {
		return ref + s[n:]
	}
	return s[:len(s)-n] + ref
}

func (r *portableRenderer) inline(nodes []editorNode, prefix string, cell bool) {
	for i, n := range nodes {
		if n.Type == "hardBreak" {
			if cell {
				r.add(" ")
			} else {
				r.add("\\\n", prefix)
			}
			continue
		}
		s := mdText(n.Text)
		var destination string
		for _, m := range n.Marks {
			switch m.Type {
			case "code":
				s = singleLine.Replace(n.Text)
				if cell {
					s = strings.ReplaceAll(s, "|", "\\|")
				}
				fence := codeFence(s, 1)
				if strings.HasPrefix(s, "`") || strings.HasSuffix(s, "`") || (strings.HasPrefix(s, " ") && strings.HasSuffix(s, " ") && strings.Trim(s, " ") != "") {
					s = " " + s + " "
				}
				s = fence + s + fence
			case "bold":
				s = "**" + s + "**"
			case "italic":
				s = "*" + s + "*"
			case "strike":
				s = "~~" + s + "~~"
			case "link":
				destination = r.link(portableString(m.Attrs["href"]))
			default:
				r.warn("Markdown 未保留格式：" + m.Type)
			}
		}
		// A link encloses its marks. Otherwise adjacent bold runs can
		// join across the link into a single, ambiguous delimiter run.
		if destination != "" {
			s = "[" + s + "](" + mdDestination.Replace(destination) + ")"
		} else {
			if i > 0 && emphasisEdge(nodes[i-1], false) {
				s = escapeNeighbor(s, true)
			}
			if i+1 < len(nodes) && emphasisEdge(nodes[i+1], true) {
				s = escapeNeighbor(s, false)
			}
		}
		r.add(s)
	}
}

func portableText(n editorNode) string {
	var b strings.Builder
	var visit func(editorNode)
	visit = func(n editorNode) {
		if n.Type == "hardBreak" {
			b.WriteByte('\n')
		}
		b.WriteString(n.Text)
		for _, c := range n.Content {
			visit(c)
		}
	}
	visit(n)
	return b.String()
}

func (r *portableRenderer) markdown(root editorNode) []byte {
	r.blocks(root.Content, "", true)
	r.add("\n")
	return r.buf.Bytes()
}

func (r *portableRenderer) blocks(nodes []editorNode, prefix string, anchors bool) {
	for i, n := range nodes {
		if r.err != nil {
			return
		}
		if i > 0 {
			r.add("\n", prefix, "\n", prefix)
		}
		if id := portableString(n.Attrs["id"]); anchors && validUUID(id) {
			r.add(`<a id="b-`, id, "\"></a>\n\n")
		}
		switch n.Type {
		case "heading", "paragraph":
			if n.Type == "heading" {
				r.add(strings.Repeat("#", min(6, portableNumber(n.Attrs["level"]))), " ")
			}
			r.inline(n.Content, prefix, false)
		case "horizontalRule":
			r.add("---")
		case "blockquote":
			r.add("> ")
			r.blocks(n.Content, prefix+"> ", false)
		case "orderedList", "bulletList", "taskList":
			for j, item := range n.Content {
				if j > 0 {
					r.add("\n", prefix)
				}
				marker := "- "
				if n.Type == "orderedList" {
					marker = strconv.Itoa(portableNumber(n.Attrs["start"])+j) + ". "
				}
				r.add(marker)
				if item.Type == "taskItem" {
					if item.Attrs["checked"] == true {
						r.add("[x] ")
					} else {
						r.add("[ ] ")
					}
				}
				r.blocks(item.Content, prefix+strings.Repeat(" ", len(marker)), false)
			}
		case "codeBlock":
			text := lineEndings.Replace(portableText(n))
			fence := codeFence(text, 3)
			lang := portableString(n.Attrs["language"])
			if !codeLanguage.MatchString(lang) {
				lang = ""
			}
			r.add(fence, lang)
			for line := range strings.SplitSeq(text, "\n") {
				r.add("\n", prefix, line)
				if r.err != nil {
					return
				}
			}
			r.add("\n", prefix, fence)
		case "image", "attachment":
			fallback := "附件"
			if n.Type == "image" {
				fallback = "图片"
			}
			name := cmp.Or(portableString(n.Attrs["alt"]), portableString(n.Attrs["name"]), fallback)
			url := r.asset(n)
			if url == "" {
				r.warn("缺失附件路径。")
				r.add(mdText(name))
				continue
			}
			if n.Type == "image" {
				r.add("!")
			}
			r.add("[", mdText(name), "](", mdDestination.Replace(url))
			if title := portableString(n.Attrs["title"]); n.Type == "image" && title != "" {
				r.add(` "`, html.EscapeString(strings.ReplaceAll(singleLine.Replace(title), `\`, `\\`)), `"`)
			}
			r.add(")")
		case "table":
			r.table(n, prefix)
		}
	}
}

func (r *portableRenderer) table(n editorNode, prefix string) {
	// Pad only the header to the widest row. Padding every short row would
	// turn a sparse table into a quadratic amount of output.
	width := 1
	for _, row := range n.Content {
		width = max(width, len(row.Content))
	}
	for index, row := range n.Content {
		if index > 0 {
			r.add("\n", prefix)
		}
		r.add("|")
		for _, cell := range row.Content {
			if (cell.Type == "tableHeader") != (index == 0) {
				r.warn("GFM 表格将首行作为表头，其他行作为正文。")
			}
			r.add(" ")
			if len(cell.Content) == 1 && cell.Content[0].Type == "paragraph" && portableNumber(cell.Attrs["colspan"]) == 1 && portableNumber(cell.Attrs["rowspan"]) == 1 {
				r.inline(cell.Content[0].Content, prefix, true)
			} else {
				r.warn("复杂表格单元格在 Markdown 中已展平。")
				for j, c := range cell.Content {
					if j > 0 {
						r.add(" ")
					}
					r.add(mdText(portableText(c)))
				}
			}
			r.add(" |")
		}
		if index == 0 {
			r.add(strings.Repeat("  |", width-len(row.Content)), "\n", prefix, "|", strings.Repeat(" --- |", width))
		}
	}
}
