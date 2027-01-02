package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"
)

const maxMarkdownSize = 8 << 20

// Only the information visible in the local preview is compared. Neither
// the browser's node tree nor any client-provided IDs are used for writes.
type markdownPreview struct {
	Blocks   int      `json:"blocks"`
	Excerpt  string   `json:"excerpt"`
	Warnings []string `json:"warnings"`
}

func (p markdownPreview) matches(other markdownPreview) bool {
	return p.Blocks == other.Blocks && p.Excerpt == other.Excerpt && slices.Equal(p.Warnings, other.Warnings)
}

func parseMarkdown(ctx context.Context, input []byte) (document, markdownPreview, error) {
	root, warnings, err := decodeMarkdown(ctx, input)
	if err != nil {
		return document{}, markdownPreview{}, err
	}
	doc, err := inspectTree(root, nil, true)
	if err != nil {
		return document{}, markdownPreview{}, err
	}
	// Match the size limit for ordinary JSON page creation.
	if len(doc.raw) > 16<<20 {
		return document{}, markdownPreview{}, fail(413, "Markdown 转换后的正文超过 16 MiB。")
	}
	preview := markdownPreview{Blocks: len(root.Content), Warnings: append([]string{}, warnings...)}
	excerpt := make([]rune, 0, 180)
	for i, n := range root.Content[:min(len(root.Content), 4)] {
		if i > 0 {
			excerpt = append(excerpt, ' ')
		}
		if len(excerpt) < 180 {
			for _, c := range portableText(n) {
				excerpt = append(excerpt, c)
				if len(excerpt) == 180 {
					break
				}
			}
		}
		if len(excerpt) == 180 {
			break
		}
	}
	preview.Excerpt = string(excerpt)
	return doc, preview, ctx.Err()
}

// A standalone Markdown document keeps server attachment URLs and the
// original spelling of links to other pages. Only its own block anchors move.
func exportMarkdown(w http.ResponseWriter, req *http.Request, m portableManifest, raw []byte) error {
	var root editorNode
	if err := json.Unmarshal(raw, &root); err != nil {
		return err
	}
	self := "/p/" + m.PageID
	renderer := portableRenderer{
		left:     16 << 20,
		warnings: []string{},
		asset: func(n editorNode) string {
			if id := portableAssetID(n); validUUID(id) {
				return "/api/assets/" + id
			}
			return ""
		},
		link: func(href string) string {
			if !validDocumentLink(href) {
				return ""
			}
			if path, anchor, ok := strings.Cut(portableHref(href, m.Origin), "#b-"); ok && strings.EqualFold(path, self) && validUUID(anchor) {
				return "#b-" + strings.ToLower(anchor)
			}
			return href
		},
	}
	data := renderer.markdown(root)
	if renderer.err != nil {
		return fail(413, "Markdown 文件超过 16 MiB。")
	}
	if len(data) > maxMarkdownSize {
		renderer.warn("Markdown 文件超过 8 MiB，再次导入前需要拆分。")
	}
	if err := req.Context().Err(); err != nil {
		return err
	}
	warnings, err := json.Marshal(renderer.warnings)
	if err != nil {
		return err
	}
	setDownloadHeaders(w, m.Title, ".md", "text/markdown; charset=utf-8", int64(len(data)))
	w.Header().Set("X-Markdown-Warnings", url.PathEscape(string(warnings)))
	if req.Method != http.MethodHead {
		if _, err = w.Write(data); err != nil {
			panic(http.ErrAbortHandler)
		}
	}
	return nil
}
