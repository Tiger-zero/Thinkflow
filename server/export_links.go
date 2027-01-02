package server

import "strings"

// The single-document ZIP has two different link targets. HTML can point
// to any block in the package. Markdown only emits top-level anchors.
func (r *portableRenderer) resolveLinks(root editorNode, m *portableManifest, paths map[string]string) {
	type anchor struct {
		id  string
		top bool
	}
	var blocks map[string]anchor
	var collect func(editorNode, bool)
	collect = func(n editorNode, top bool) {
		if id := portableString(n.Attrs["id"]); id != "" {
			blocks[strings.ToLower(id)] = anchor{id, top}
		}
		for _, c := range n.Content {
			collect(c, false)
		}
	}
	external := map[string]bool{}
	self := "/p/" + m.PageID
	r.link = func(raw string) string {
		local := portableHref(raw, m.Origin)
		if local == "" {
			return ""
		}
		path, id, hasBlock := strings.Cut(local, "#b-")
		if hasBlock && (path == "" || strings.EqualFold(path, self)) {
			if blocks == nil {
				blocks = map[string]anchor{}
				for _, n := range root.Content {
					collect(n, true)
				}
			}
			a, found := blocks[strings.ToLower(id)]
			if found && (a.top || r.html) {
				return "#b-" + a.id
			}
			if !r.html {
				if !found {
					r.warn("文中有未找到目标的块定位链接，已保留原地址。")
				} else {
					r.warn("Markdown 只保留顶层块定位。嵌套块链接仍指向原页，需要访问原服务器。")
					if path == "" {
						return m.Origin + self + local
					}
				}
			}
		}
		if paths == nil {
			return raw
		}
		if r.html && strings.EqualFold(local, self) {
			r.warn("图文包导入后，指向原页开头的链接会定位到新页首块。")
			return "#document"
		}
		if id, ok := strings.CutPrefix(local, "/api/assets/"); ok {
			return paths[strings.ToLower(id)]
		}
		if strings.HasPrefix(local, "/p/") {
			if r.html && !external[local] {
				external[local] = true
				m.ExternalLinks = append(m.ExternalLinks, local)
			}
			return m.Origin + local
		}
		return local
	}
}
