package server

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func templateCopyEnabled() bool {
	return os.Getenv("THINKFLOW_TEMPLATE_COPY_V1") == "1"
}

func (a *App) createFromTemplate(w http.ResponseWriter, r *http.Request) error {
	var input struct {
		Key        string          `json:"key"`
		InstanceID string          `json:"instanceId"`
		SourceID   string          `json:"sourceId"`
		Title      string          `json:"title"`
		ParentID   json.RawMessage `json:"parentId"`
		Doc        json.RawMessage `json:"doc"`
	}
	// Only identifiers and a title travel over this route.
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	if err := decode(r, &input); err != nil {
		return err
	}
	if !validUUID(input.Key) || !validUUID(input.InstanceID) || !validUUID(input.SourceID) {
		return fail(400, "缺少有效的请求键、站点或来源页面")
	}
	// The caller must explicitly select the root (null) or a parent.
	var parent *string
	if json.Unmarshal(input.ParentID, &parent) != nil || (parent != nil && !validUUID(*parent)) {
		return fail(400, "请指定父页面或根目录")
	}
	if input.Doc != nil {
		return fail(400, "复制已有页面时无需提交正文")
	}
	title, err := pageTitle(input.Title)
	if err != nil {
		return err
	}
	// Only immutable input belongs in the fingerprint. The source can change
	// or disappear after a commit whose acknowledgement the client missed.
	payload, err := json.Marshal([]any{input.InstanceID, input.SourceID, title, parent})
	if err != nil {
		return err
	}
	return a.commitCreation(w, r, pageCreation{
		pageMeta: pageMeta{Title: title, ParentID: parent},
		key:      input.Key, fingerprint: sessionDigest("template-copy-v1:" + string(payload)),
		sourceID: input.SourceID, instanceID: input.InstanceID,
	})
}

// Explicit template selection never falls back to a blank page. Match the
// full-page read, including the latest committed collaboration checkpoint.
func readTemplate(ctx context.Context, tx pgx.Tx, owner, sourceID string) (json.RawMessage, error) {
	var raw json.RawMessage
	err := tx.QueryRow(ctx, "SELECT COALESCE(d.pending,v.doc)"+currentPage+
		" WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL", sourceID, owner).Scan(&raw)
	return raw, pageError(err)
}

// Allocate every block ID before resolving forward links and nested anchors.
// Daily notes and explicit copies share this transformation, not their fallback.
func cloneTemplateDoc(raw json.RawMessage, sourceID string) (document, error) {
	var root editorNode
	if err := json.Unmarshal(raw, &root); err != nil {
		return document{}, err
	}
	ids := map[string]string{}
	var visit func(*editorNode)
	visit = func(n *editorNode) {
		if id, ok := n.Attrs["id"].(string); ok {
			fresh := uuid.NewString()
			ids[strings.ToLower(id)] = fresh
			n.Attrs["id"] = fresh
		}
		for i := range n.Content {
			visit(&n.Content[i])
		}
	}
	visit(&root)
	var relink func(*editorNode)
	relink = func(n *editorNode) {
		for _, mark := range n.Marks {
			href, _ := mark.Attrs["href"].(string)
			page, block, found := strings.Cut(href, "#b-")
			if mark.Type == "link" && found && (page == "" || strings.EqualFold(page, "/p/"+sourceID)) {
				if target, ok := ids[strings.ToLower(block)]; ok {
					mark.Attrs["href"] = "#b-" + target
				}
			}
		}
		for i := range n.Content {
			relink(&n.Content[i])
		}
	}
	relink(&root)
	return inspectTree(root, nil, false, false)
}
