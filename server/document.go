package server

import (
	"encoding/json"
	"net/url"
	"slices"
	"strings"
	"unicode"

	"github.com/google/uuid"
)

// Store the validated node tree, including extension attributes. The search
// and attachment indexes are derived from exactly the same tree.
type editorNode struct {
	Type    string       `json:"type"`
	Attrs   M            `json:"attrs,omitempty"`
	Content []editorNode `json:"content,omitempty"`
	Text    string       `json:"text,omitempty"`
	Marks   []editorMark `json:"marks,omitempty"`
}
type editorMark struct {
	Type  string `json:"type"`
	Attrs M      `json:"attrs,omitempty"`
}

// The validator tracks only document invariants. The CLI validates without
// constructing the search index or collecting version asset references.
type docValidator struct {
	blockIDs  map[string]bool
	assignIDs bool
}

var documentBlocks = []string{"paragraph", "heading", "blockquote", "bulletList", "orderedList", "taskList", "codeBlock", "image", "attachment", "table", "horizontalRule"}
var allowedChildren = map[string][]string{
	"doc": documentBlocks, "blockquote": documentBlocks, "listItem": documentBlocks, "taskItem": documentBlocks,
	"tableCell": documentBlocks, "tableHeader": documentBlocks,
	"paragraph": {"text", "hardBreak"}, "heading": {"text", "hardBreak"}, "codeBlock": {"text"},
	"bulletList": {"listItem"}, "orderedList": {"listItem"}, "taskList": {"taskItem"},
	"table": {"tableRow"}, "tableRow": {"tableHeader", "tableCell"},
}

func (a *App) validateDoc(raw []byte) error {
	_, err := scanDocument(raw, false, nil)
	return err
}

// The optional visitor is called in document order, once per validated node.
// Only publish its results after the entire tree has passed validation.
func scanDocument(raw json.RawMessage, assignIDs bool, visit func(validatedNode)) (json.RawMessage, error) {
	var root editorNode
	if json.Unmarshal(raw, &root) != nil || root.Type != "doc" || len(root.Content) == 0 || len(root.Marks) > 0 || root.Text != "" {
		return nil, fail(400, "文档格式不正确")
	}
	v := docValidator{blockIDs: make(map[string]bool), assignIDs: assignIDs}
	if err := v.walk(&root, 0, visit); err != nil {
		return nil, err
	}
	if assignIDs {
		return json.Marshal(root)
	}
	return raw, nil
}

// Copy only validated values to the visitor. Projecting text and references
// must never mutate the node tree that will become the stored snapshot.
type validatedNode struct {
	kind    string
	blockID string
	linkTarget
	text string
}

func (v *docValidator) walk(parent *editorNode, depth int, visit func(validatedNode)) error {
	for i := range parent.Content {
		n := &parent.Content[i]
		if depth > 70 || !slices.Contains(allowedChildren[parent.Type], n.Type) {
			return fail(400, "正文结构不受支持")
		}
		node, err := v.checkNode(n, parent.Type)
		if err != nil {
			return err
		}
		if visit != nil {
			visit(node)
		}
		if len(n.Content) != 0 {
			if err := v.walk(n, depth+1, visit); err != nil {
				return err
			}
		}
	}
	return nil
}

func (v *docValidator) checkNode(n *editorNode, parent string) (validatedNode, error) {
	if n.Type == "text" || n.Type == "hardBreak" {
		if n.Content != nil || (n.Type == "text") != (n.Text != "") || strings.ContainsRune(n.Text, 0) {
			return validatedNode{}, fail(400, "无效文本节点")
		}
		if len(n.Marks) > 0 && parent == "codeBlock" {
			return validatedNode{}, fail(400, "此节点不允许文字格式")
		}
		target, err := validateMarks(n.Marks)
		return validatedNode{kind: n.Type, text: n.Text, linkTarget: target}, err
	}
	if len(v.blockIDs) >= 50000 || len(n.Marks) != 0 || n.Text != "" {
		return validatedNode{}, fail(400, "块数量或格式不正确")
	}
	if n.Attrs == nil {
		n.Attrs = M{}
	}
	id, _ := n.Attrs["id"].(string)
	if n.Attrs["id"] == nil && v.assignIDs {
		id = uuid.NewString()
		n.Attrs["id"] = id
	}
	id = strings.ToLower(id)
	if !validUUID(id) || v.blockIDs[id] {
		return validatedNode{}, fail(400, "块 ID 缺失、重复或无效")
	}
	v.blockIDs[id] = true
	switch n.Type {
	case "listItem", "taskItem":
		if len(n.Content) == 0 || n.Content[0].Type != "paragraph" {
			return validatedNode{}, fail(400, "列表项缺少段落")
		}
	// A tableRow may be fully covered by cells spanning from the previous row.
	case "blockquote", "table", "tableCell", "tableHeader", "taskList", "bulletList", "orderedList":
		if len(n.Content) == 0 {
			return validatedNode{}, fail(400, "块内缺少必需的子节点")
		}
	case "heading":
		level, _ := n.Attrs["level"].(float64)
		if level < 1 || level > 6 || level != float64(int(level)) {
			return validatedNode{}, fail(400, "标题级别不正确")
		}
	}
	node := validatedNode{kind: n.Type, blockID: id}
	if n.Type == "image" || n.Type == "attachment" {
		var err error
		node.assetID, node.text, err = validateAsset(n.Attrs)
		if err != nil {
			return validatedNode{}, err
		}
	}
	return node, nil
}

func validateAsset(attrs M) (assetID, label string, err error) {
	id, _ := attrs["assetId"].(string)
	for _, key := range []string{"src", "href"} {
		if attrs[key] == nil {
			continue
		}
		src, ok := attrs[key].(string)
		if !ok {
			return "", "", fail(400, "附件地址无效")
		}
		if src == "" {
			continue
		}
		fromURL, ok := strings.CutPrefix(src, "/api/assets/")
		if attrs["assetId"] == nil && id == "" {
			id = fromURL
		}
		if !ok || !strings.EqualFold(id, fromURL) {
			return "", "", fail(400, "附件地址与文件不匹配")
		}
	}
	if !validUUID(id) {
		return "", "", fail(400, "图片或附件必须是已上传的文件")
	}
	for _, key := range []string{"alt", "name", "title"} {
		if attrs[key] == nil {
			continue
		}
		value, ok := attrs[key].(string)
		if !ok || strings.ContainsRune(value, 0) {
			return "", "", fail(400, "附件描述无效")
		}
		if value != "" {
			return id, value, nil
		}
	}
	return id, "", nil
}

type linkTarget struct {
	assetID     string
	targetPage  string
	targetBlock string
}

func validateMarks(marks []editorMark) (linkTarget, error) {
	if len(marks) == 0 {
		return linkTarget{}, nil
	}
	var target linkTarget
	seen := make(map[string]bool)
	for _, mark := range marks {
		if seen[mark.Type] {
			return linkTarget{}, fail(400, "文字格式重复")
		}
		seen[mark.Type] = true
		switch mark.Type {
		case "bold", "italic", "strike", "underline":
		case "code":
			if len(marks) != 1 {
				return linkTarget{}, fail(400, "行内代码不能同时使用其他格式")
			}
		case "link":
			href, _ := mark.Attrs["href"].(string)
			var ok bool
			target, ok = parseLink(href)
			if !ok {
				return linkTarget{}, fail(400, "链接地址无效")
			}
		default:
			return linkTarget{}, fail(400, "不支持的文字格式")
		}
	}
	return target, nil
}

// Only canonical relative routes feed the indexes. Absolute links are
// validated without inferring local ownership from the request host.
func parseLink(href string) (linkTarget, bool) {
	for _, r := range href {
		if r == '\\' || unicode.IsSpace(r) || unicode.IsControl(r) {
			return linkTarget{}, false
		}
	}
	if id, ok := strings.CutPrefix(href, "/api/assets/"); ok {
		if !validUUID(id) {
			return linkTarget{}, false
		}
		return linkTarget{assetID: id}, true
	}
	if id, ok := strings.CutPrefix(href, "#b-"); ok {
		return linkTarget{}, validUUID(id)
	}
	if page, ok := strings.CutPrefix(href, "/p/"); ok {
		id, block, fragment := strings.Cut(page, "#b-")
		if !validUUID(id) || (fragment && !validUUID(block)) {
			return linkTarget{}, false
		}
		return linkTarget{targetPage: strings.ToLower(id), targetBlock: strings.ToLower(block)}, true
	}
	u, err := url.Parse(href)
	if err != nil {
		return linkTarget{}, false
	}
	switch u.Scheme {
	case "http", "https":
		return linkTarget{}, u.Hostname() != ""
	case "mailto":
		return linkTarget{}, u.Opaque != ""
	}
	return linkTarget{}, false
}
