package server

import (
	"bytes"
	"encoding/json"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
)

// A draft copy keeps its existing attachment references. Only an explicit ZIP
// import supplies a (possibly empty) replacement map and may change their IDs.
func copyDocument(raw json.RawMessage, sourcePage, origin string) (document, error) {
	if sourcePage != "" && !validUUID(sourcePage) {
		return document{}, fail(400, "来源页面 ID 无效")
	}
	return duplicateDocument(raw, sourcePage, origin, origin, nil)
}

type documentCopy struct {
	sourcePage, sourceOrigin, origin string
	assets                           map[string]stagedAsset
	blocks                           map[string]string
	first                            string
}

func duplicateDocument(raw []byte, sourcePage, sourceOrigin, origin string, assets map[string]stagedAsset) (document, error) {
	var root editorNode
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if !utf8.Valid(raw) || !json.Valid(raw) || dec.Decode(&root) != nil || root.Type != "doc" || len(root.Content) == 0 {
		return document{}, fail(400, "文档格式不正确")
	}
	c := documentCopy{sourcePage: sourcePage, sourceOrigin: sourceOrigin, origin: origin, assets: assets, blocks: map[string]string{}}
	if err := c.assign(&root, -1); err != nil {
		return document{}, err
	}
	c.first = portableString(root.Content[0].Attrs["id"])
	if err := c.rewrite(&root); err != nil {
		return document{}, err
	}
	data, err := json.Marshal(root)
	if err != nil {
		return document{}, err
	}
	doc, err := inspectDocument(data, false)
	if err != nil {
		return document{}, err
	}
	if assets != nil && len(doc.assets) != len(assets) {
		return document{}, fail(400, "图文包包含正文未引用的附件。")
	}
	return doc, nil
}

// Assign all block IDs before resolving links, including forward references.
func (c *documentCopy) assign(n *editorNode, depth int) error {
	if depth > 70 {
		return fail(400, "正文节点数量或层级不受支持。")
	}
	if n.Type != "doc" && n.Type != "text" && n.Type != "hardBreak" {
		if n.Attrs == nil {
			n.Attrs = M{}
		}
		id := uuid.NewString()
		if old := n.Attrs["id"]; old != nil {
			key := strings.ToLower(portableString(old))
			if !validUUID(key) || c.blocks[key] != "" {
				return fail(400, "块 ID 无效或重复。")
			}
			c.blocks[key] = id
		}
		n.Attrs["id"] = id
	}
	for i := range n.Content {
		if err := c.assign(&n.Content[i], depth+1); err != nil {
			return err
		}
	}
	return nil
}

func (c *documentCopy) rewrite(n *editorNode) error {
	if c.assets != nil && (n.Type == "image" || n.Type == "attachment") {
		// Reject mismatched src/href before replacing them. Overwriting them
		// first would hide references to assets outside the package.
		id := portableAssetID(*n)
		asset, ok := c.assets[strings.ToLower(id)]
		if !ok {
			return fail(400, "正文引用了缺失的附件。")
		}
		for _, key := range []string{"src", "href"} {
			if n.Attrs[key] == nil || n.Attrs[key] == "" {
				continue
			}
			ref, ok := strings.CutPrefix(portableString(n.Attrs[key]), "/api/assets/")
			if !ok || !strings.EqualFold(ref, id) {
				return fail(400, "附件地址与文件不匹配")
			}
			n.Attrs[key] = "/api/assets/" + asset.ID
		}
		n.Attrs["assetId"] = asset.ID
		if n.Type == "image" {
			if ext := assetExtension(asset.MIME); ext == "pdf" || ext == "bin" {
				return fail(400, "图片类型不受支持。")
			}
			n.Attrs["src"] = "/api/assets/" + asset.ID
		}
	}
	for i := range n.Marks {
		m := &n.Marks[i]
		if m.Type != "link" {
			if c.assets != nil {
				m.Attrs = nil
			}
			continue
		}
		target, err := c.link(portableString(m.Attrs["href"]))
		if err != nil {
			return err
		}
		if c.assets != nil {
			m.Attrs = M{}
		}
		m.Attrs["href"] = target
	}
	for i := range n.Content {
		if err := c.rewrite(&n.Content[i]); err != nil {
			return err
		}
	}
	return nil
}

func (c *documentCopy) link(raw string) (string, error) {
	href := portableHref(raw, c.sourceOrigin)
	path, block, anchor := strings.Cut(href, "#b-")
	self := c.sourcePage != "" && strings.EqualFold(path, "/p/"+c.sourcePage)
	if anchor && (path == "" || self) {
		if id := c.blocks[strings.ToLower(block)]; id != "" {
			return "#b-" + id, nil
		}
	}
	if c.assets == nil {
		// Draft copies preserve all other links, including their spelling.
		if !validDocumentLink(raw) {
			return "", fail(400, "链接地址无效")
		}
		return raw, nil
	}
	if raw == "#document" || self && !anchor {
		return "#b-" + c.first, nil
	}
	if href == "" {
		return "", fail(400, "链接地址无效")
	}
	if id, ok := strings.CutPrefix(href, "/api/assets/"); ok {
		a, ok := c.assets[strings.ToLower(id)]
		if !ok {
			return "", fail(400, "正文链接引用了包外附件。")
		}
		return "/api/assets/" + a.ID, nil
	}
	if c.sourceOrigin != c.origin {
		if strings.HasPrefix(href, "/p/") {
			return c.sourceOrigin + href, nil
		}
		if strings.HasPrefix(portableHref(raw, c.origin), "/api/assets/") {
			return "", fail(400, "正文链接引用了包外附件。")
		}
	}
	return href, nil
}
