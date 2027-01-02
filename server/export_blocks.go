package server

import (
	"cmp"
	"html"
	"slices"
	"strconv"
	"strings"
)

func portableOutline(root editorNode) string {
	if !slices.ContainsFunc(root.Content, func(n editorNode) bool { return n.Type == "tableOfContents" }) {
		return ""
	}
	var b strings.Builder
	var levels []int
	for _, n := range root.Content {
		id := portableString(n.Attrs["id"])
		if n.Type != "heading" || !validUUID(id) {
			continue
		}
		level := portableNumber(n.Attrs["level"])
		for len(levels) > 0 && levels[len(levels)-1] >= level {
			levels = levels[:len(levels)-1]
		}
		label := html.EscapeString(cmp.Or(portableText(n), "未命名章节"))
		b.WriteString(`<li style="margin-inline-start:` + strconv.Itoa(len(levels)) + `em"><a href="#b-` + id + `">` + label + "</a></li>")
		levels = append(levels, level)
	}
	if b.Len() == 0 {
		return "<strong>页面目录</strong><p>暂无标题</p>"
	}
	return "<strong>页面目录</strong><ul>" + b.String() + "</ul>"
}

type portableNote struct {
	id                  string
	number, total, seen int
}

func (r *portableRenderer) noteFor(n editorNode) *portableNote {
	if r.inNote || len(r.notes) == 0 || !strings.Contains(n.Text, "※") {
		return nil
	}
	for _, mark := range n.Marks {
		if mark.Type == "link" {
			if target, ok := strings.CutPrefix(portableString(mark.Attrs["href"]), "#b-"); ok {
				return r.notes[strings.ToLower(target)]
			}
		}
	}
	return nil
}

// Number definitions once, in first-reference order. HTML needs every
// occurrence for return links, even adjacent markers in one text run.
func (r *portableRenderer) indexNotes(root editorNode) {
	for _, n := range root.Content {
		if id := portableString(n.Attrs["id"]); n.Type == "footnote" && validUUID(id) {
			if r.notes == nil {
				r.notes = map[string]*portableNote{}
			}
			r.notes[strings.ToLower(id)] = &portableNote{id: id}
		}
	}
	if len(r.notes) == 0 {
		return
	}
	count := 0
	var walk func(editorNode)
	walk = func(n editorNode) {
		if n.Type == "footnote" {
			return
		}
		if note := r.noteFor(n); note != nil {
			if note.number == 0 {
				count++
				note.number = count
			}
			note.total += strings.Count(n.Text, "※")
		}
		for _, child := range n.Content {
			walk(child)
		}
	}
	walk(root)
}

func (r *portableRenderer) noteReference(n editorNode, prefix string, cell bool) bool {
	note := r.noteFor(n)
	if note == nil {
		return false
	}
	n.Marks = slices.DeleteFunc(slices.Clone(n.Marks), func(mark editorMark) bool { return mark.Type == "link" })
	number := strconv.Itoa(note.number)
	first := true
	for part := range strings.SplitSeq(n.Text, "※") {
		if r.err != nil {
			return true
		}
		if !first {
			if r.html {
				note.seen++
				r.add(`<sup id="note-`, number, "-", strconv.Itoa(note.seen), `"><a href="#b-`, note.id, `">[`, number, "]</a></sup>")
			} else {
				r.add("[^", number, "]")
			}
		}
		first = false
		if part != "" {
			n.Text = part
			if r.html {
				r.htmlBlock(n)
			} else {
				r.inline([]editorNode{n}, prefix, cell)
			}
		}
	}
	return true
}

func (r *portableRenderer) writeNote(n editorNode, id string) {
	note := r.notes[strings.ToLower(portableString(n.Attrs["id"]))]
	r.inNote = true
	defer func() { r.inNote = false }()
	number := ""
	if note != nil && note.total != 0 {
		number = strconv.Itoa(note.number)
	}
	if !r.html {
		if number == "" {
			r.warn("未引用的脚注已按普通段落保留。")
			r.add("【未引用脚注】")
		} else {
			r.add("[^", number, "]: ")
		}
		r.inline(n.Content, "    ", false)
		return
	}
	r.add("<aside", id, ">")
	if number == "" {
		r.add("未引用 ")
	} else {
		r.add("[", number, "] ")
	}
	for _, c := range n.Content {
		r.htmlBlock(c)
	}
	if number != "" {
		for i := 1; i <= note.total && r.err == nil; i++ {
			ref := strconv.Itoa(i)
			r.add(` <a href="#note-`, number, "-", ref, `">↩`)
			if note.total > 1 {
				r.add(ref)
			}
			r.add("</a>")
		}
	}
	r.add("</aside>")
}

var portableHighlights = map[string]string{"yellow": "#fff0a6", "green": "#caf2d8", "blue": "#cee8ff", "pink": "#ffd6e5", "purple": "#ead9fe"}

func (r *portableRenderer) taskMarker(item editorNode) {
	done := item.Attrs["checked"] == true
	state := ""
	if !done {
		switch item.Attrs["taskState"] {
		case "doing":
			state = "进行中"
		case "cancelled":
			state = "已取消"
		}
	}
	date := portableString(item.Attrs["taskDate"])
	if r.html {
		switch {
		case done:
			r.add("☑ ")
		case state == "进行中":
			r.add("◐ 进行中 ")
		case state == "已取消":
			r.add("⊘ 已取消 ")
		default:
			r.add("☐ ")
		}
		if date != "" {
			r.add(html.EscapeString(date), " ")
		}
		return
	}
	if done {
		r.add("[x] ")
	} else {
		r.add("[ ] ")
	}
	if date != "" && state != "" {
		state += " · "
	}
	if state != "" || date != "" {
		r.add("【", state, mdText(date), "】 ")
	}
}
