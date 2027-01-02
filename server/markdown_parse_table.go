package server

import (
	"bytes"
	"regexp"

	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	gfm "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
)

var deepMarkdownPrefix = regexp.MustCompile(`^([ \t]*(>|[-*+][ \t]|[0-9]{1,9}[.)][ \t])){71}`)

func checkMarkdownInput(input []byte) error {
	lines, syntax := 0, 0
	for _, b := range input {
		switch b {
		case '\n':
			lines++
		case '[', '*', '_', '~', '>', '|', '`', '<':
			syntax++
		}
	}
	if lines > 300000 || syntax > 600000 {
		return fail(413, "Markdown 结构过于复杂。")
	}
	// Only line starts can open a chain of nested containers. Avoid running
	// a multiline regexp over the body of every paragraph.
	for line := range bytes.SplitSeq(input, []byte("\n")) {
		if len(line) >= 71 && deepMarkdownPrefix.Match(line) {
			return fail(413, "Markdown 结构过于复杂。")
		}
	}
	return nil
}

var tableSeparator = regexp.MustCompile(`^[\t :|-]+$`)

// Run before Goldmark's GFM table transformer. Its default row parser pads
// to header width (multiplying rows by columns) and drops excess cells.
func (m *markdownDecoder) Transform(p *ast.Paragraph, reader text.Reader, pc parser.Context) {
	lines := p.Lines()
	if lines.Len() < 2 {
		return
	}
	for i := 1; i < lines.Len(); i++ {
		seg := lines.At(i)
		line := bytes.TrimSpace(seg.Value(m.source))
		if !bytes.ContainsRune(line, '-') || !tableSeparator.Match(line) {
			continue
		}
		width := bytes.Count(bytes.Trim(line, "|"), []byte("|")) + 1
		rows := lines.Len() - i + 1
		if width > (25000-m.cells)/rows {
			m.err = fail(413, "Markdown 表格展开后过大。")
			p.Parent().RemoveChild(p.Parent(), p)
			return
		}
	}
	parent, prev, next := p.Parent(), p.PreviousSibling(), p.NextSibling()
	extension.NewTableParagraphTransformer().Transform(p, reader, pc)
	var inserted ast.Node
	switch {
	case p.Parent() != nil:
		inserted = p.NextSibling()
	case prev != nil:
		inserted = prev.NextSibling()
	default:
		inserted = parent.FirstChild()
	}
	table, ok := inserted.(*gfm.Table)
	if !ok || inserted == next {
		return
	}
	width := len(table.Alignments)
	limit := (25000 - m.cells) / table.ChildCount()
	for row := table.FirstChild(); row != nil; row = row.NextSibling() {
		m.appendExtraCells(row, limit)
		width = max(width, row.ChildCount())
		if width > limit {
			m.err = fail(413, "Markdown 表格展开后过大。")
			return
		}
	}
	m.cells += width * table.ChildCount()
}

func (m *markdownDecoder) appendExtraCells(row ast.Node, limit int) {
	if row.Pos() < 0 || row.Pos() >= len(m.source) {
		return
	}
	line, _, _ := bytes.Cut(m.source[row.Pos():], []byte("\n"))
	pos := row.Pos()
	if trimmed := bytes.TrimLeft(line, " \t"); len(trimmed) != len(line) {
		pos += len(line) - len(trimmed)
		line = trimmed
	}
	line = bytes.TrimRight(line, " \t\r")
	line = bytes.TrimSuffix(line, []byte("|"))
	from := 0
	if len(line) > 0 && line[0] == '|' {
		from = 1
	}
	width, col := row.ChildCount(), 0
	for i := from; i <= len(line); i++ {
		if i != len(line) && (line[i] != '|' || i > 0 && line[i-1] == '\\') {
			continue
		}
		if col >= width {
			cell := gfm.NewTableCell()
			seg := text.NewSegment(pos+from, pos+i)
			seg = seg.TrimLeftSpace(m.source)
			cell.Lines().Append(seg.TrimRightSpace(m.source))
			row.AppendChild(row, cell)
			if row.ChildCount() > limit {
				return
			}
		}
		col++
		from = i + 1
	}
}

func (m *markdownDecoder) table(n *gfm.Table) editorNode {
	width := 0
	for row := n.FirstChild(); row != nil; row = row.NextSibling() {
		width = max(width, row.ChildCount())
	}
	var rows []editorNode
	kind := "tableHeader"
	for row := n.FirstChild(); row != nil && m.err == nil; row = row.NextSibling() {
		cells := make([]editorNode, 0, width)
		cell := row.FirstChild()
		for range width {
			if m.err != nil {
				break
			}
			var runs []editorNode
			if cell != nil {
				runs = m.inlines(cell, nil, 0)
				cell = cell.NextSibling()
			}
			cells = append(cells, m.newBlock(kind, nil, []editorNode{m.newBlock("paragraph", nil, runs)}))
		}
		rows = append(rows, m.newBlock("tableRow", nil, cells))
		kind = "tableCell"
	}
	return m.newBlock("table", nil, rows)
}
