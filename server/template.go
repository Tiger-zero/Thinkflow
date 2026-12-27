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
		Preview    *sourcePreview  `json:"preview"`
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
	if input.Preview != nil && (!input.Preview.valid() || input.Preview.ID != input.SourceID) {
		return fail(400, "请选择有效的来源页面并确认正文")
	}
	return a.commitCreation(w, r, pageCreation{
		pageMeta: pageMeta{Title: title, ParentID: parent},
		key:      input.Key, fingerprint: creationDigest("template-copy-v1:", input.Preview, input.InstanceID, input.SourceID, title, parent),
		preview:  input.Preview,
		sourceID: input.SourceID, scope: requestScope{BaseInstanceID: input.InstanceID},
	})
}

// Keep the original hash for legacy copies and ordinary creations.
func creationDigest(prefix string, preview *sourcePreview, fields ...any) string {
	if preview != nil {
		fields = append(fields, preview)
	}
	payload, _ := json.Marshal(fields)
	return sessionDigest(prefix + string(payload))
}

type sourcePreview struct {
	ID       string `json:"id"`
	Version  int    `json:"version"`
	Revision string `json:"revision"`
	Personal bool   `json:"personal"`
}

func (p sourcePreview) valid() bool {
	return validUUID(p.ID) && p.Version > 0 && len(p.Revision) == 64
}

// Serialize preview validation with personal saves and room commits. Read
// live_documents in a separate statement after acquiring the page lock:
// pending edits can change while the archived version stays the same.
func (page *pageCreation) readTemplate(ctx context.Context, tx pgx.Tx, owner string) (json.RawMessage, error) {
	id := page.sourceID
	if p := page.preview; p != nil {
		id = p.ID
		var version int
		var personal bool
		err := tx.QueryRow(ctx, `SELECT head_version,is_template FROM pages
			WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL FOR SHARE`, id, owner).Scan(&version, &personal)
		if err != nil {
			return nil, pageError(err)
		}
		if p.Version != version || (p.Personal && !personal) {
			return nil, fail(409, "来源页面已变化，请刷新预览后再创建")
		}
	}
	var raw json.RawMessage
	var pending bool
	err := tx.QueryRow(ctx, "SELECT COALESCE(d.pending,v.doc),d.pending IS NOT NULL"+currentPage+
		" WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL", id, owner).Scan(&raw, &pending)
	if err != nil {
		return nil, pageError(err)
	}
	// Legacy previews have only a head version and cannot attest to live edits.
	if p := page.preview; p != nil && ((p.Revision == "" && pending) || (p.Revision != "" && p.Revision != sessionDigest(string(raw)))) {
		return nil, fail(409, "来源页面已变化，请刷新预览后再创建")
	}
	return raw, nil
}

// Allocate every block ID before resolving forward links and nested anchors.
// Daily notes and explicit copies share this transformation, not their fallback.
func cloneTemplateDoc(raw json.RawMessage, sourceID, origin string) (document, error) {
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
			if mark.Type == "link" && found && sourcePagePath(page, sourceID, origin) {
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

// Only literal paths may alias this page. Keep credentials, query strings,
// other hosts and normalized routes intact, matching web/links.ts.
func sourcePagePath(page, id, origin string) bool {
	if page == "" {
		return true
	}
	if origin != "" && len(page) > len(origin) && strings.EqualFold(page[:len(origin)], origin) {
		page = page[len(origin):]
	}
	target, ok := strings.CutPrefix(page, "/p/")
	return ok && strings.EqualFold(target, id)
}
