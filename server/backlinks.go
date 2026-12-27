package server

import (
	"encoding/json"
	"net/http"
	"strconv"
)

// Check target visibility, owner readiness and source snippets in one snapshot.
// The outer query yields no row for either a missing or an inaccessible target.
const backlinksSQL = `SELECT target.ready, (
    SELECT coalesce(json_agg(hit),'[]'::json) FROM (
      SELECT p.id AS "pageId",p.title,b.id AS "blockId",
             left(b.body,160) AS text,l.target_block_id AS "targetBlockId"
      FROM page_links l
      JOIN pages p ON p.id=l.source_page_id AND p.owner_id=$2 AND p.deleted_at IS NULL
      JOIN blocks b ON b.page_id=p.id AND b.id=l.source_block_id
      WHERE target.ready AND l.target_page_id=target.id
        AND ($3::uuid IS NULL OR l.target_block_id=$3)
        AND (l.target_block_id IS NULL OR EXISTS (
          SELECT FROM blocks WHERE page_id=target.id AND id=l.target_block_id
        ))
      ORDER BY p.title,p.id,b.ordinal,l.target_block_id NULLS FIRST
      LIMIT $4 OFFSET $5
    ) hit
  ) FROM (
    SELECT p.id,NOT EXISTS (
        SELECT FROM pages WHERE owner_id=$2 AND link_index_version IS DISTINCT FROM head_version
      ) AS ready
    FROM pages p WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL
      AND ($3::uuid IS NULL OR EXISTS (SELECT FROM blocks WHERE page_id=p.id AND id=$3))
  ) target`

func (a *App) backlinks(w http.ResponseWriter, r *http.Request) error {
	params := r.URL.Query()
	var block *string
	if id := params.Get("blockId"); id != "" {
		if !validUUID(id) {
			return fail(400, "无效的块 ID")
		}
		block = &id
	}
	limit, offset := 20, 0
	var err error
	if params.Has("limit") {
		limit, err = strconv.Atoi(params.Get("limit"))
		if err != nil || limit < 1 || limit > 100 {
			return fail(400, "每次可读取 1 至 100 条引用")
		}
	}
	if params.Has("offset") {
		offset, err = strconv.Atoi(params.Get("offset"))
		if err != nil || offset < 0 || offset > 1_000_000 {
			return fail(400, "引用起始位置无效")
		}
	}
	var ready bool
	var items []json.RawMessage
	err = a.db.QueryRow(r.Context(), backlinksSQL, r.PathValue("id"), actorID(r), block, limit+1, offset).Scan(&ready, &items)
	if err != nil {
		return pageError(err)
	}
	more := len(items) > limit
	if more {
		items = items[:limit]
	}
	return respond(w, 200, M{"items": items, "hasMore": more, "ready": ready})
}
