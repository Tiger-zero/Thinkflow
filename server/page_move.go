package server

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Relative moves keep their meaning even when the browser has an old tree.
// An empty kind represents the legacy zero-based position after removing id.
type pageMove struct {
	kind, target string
	position     int64
}

func parsePageMove(raw, position json.RawMessage, id string) (*pageMove, error) {
	if position != nil {
		var n *int64
		if json.Unmarshal(position, &n) != nil || n == nil || *n < 0 || *n > 1<<53-1 {
			return nil, fail(400, "无效排序位置")
		}
		return &pageMove{position: *n}, nil
	}
	if raw == nil {
		return nil, nil
	}
	var body struct {
		Kind     string          `json:"kind"`
		TargetID json.RawMessage `json:"targetId"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&body) != nil {
		return nil, fail(400, "无效移动操作")
	}
	m := &pageMove{kind: body.Kind}
	switch m.kind {
	case "up", "down":
		if body.TargetID != nil {
			return nil, fail(400, "上下移动不能指定目标页面")
		}
	case "before", "after", "inside":
		if json.Unmarshal(body.TargetID, &m.target) != nil || !validUUID(m.target) {
			return nil, fail(400, "无效目标页面")
		}
		m.target = strings.ToLower(m.target)
		if m.target == id {
			return nil, fail(400, "不能移到自身")
		}
	default:
		return nil, fail(400, "无效移动操作")
	}
	return m, nil
}

// Resolve the anchor only after lockTree, in the same transaction as reorder.
func (m pageMove) destination(ctx context.Context, tx pgx.Tx, owner string) (*string, error) {
	var parent *string
	err := tx.QueryRow(ctx, "SELECT parent_id FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL", m.target, owner).Scan(&parent)
	if err != nil {
		return nil, pageError(err)
	}
	if m.kind == "inside" {
		return &m.target, nil
	}
	return parent, nil
}

func (m pageMove) reorder(ctx context.Context, tx pgx.Tx, owner, id string, parent *string) (int64, error) {
	// Keep the same tie-breaker as listPages for old trees with duplicate slots.
	// Use equality (or IS NULL) so pages_tree can restrict the scan to this group.
	query := "SELECT id,position FROM pages WHERE owner_id=$1 AND deleted_at IS NULL AND "
	args := []any{owner}
	if parent == nil {
		query += "parent_id IS NULL"
	} else {
		query += "parent_id=$2"
		args = append(args, *parent)
	}
	rows, err := tx.Query(ctx, query+" ORDER BY position,id", args...)
	if err != nil {
		return 0, err
	}
	type sibling struct {
		id  string
		pos int64
	}
	var s sibling
	var siblings []sibling
	var sourcePos int64
	source, anchor := -1, -1
	_, err = pgx.ForEachRow(rows, []any{&s.id, &s.pos}, func() error {
		if s.id == id {
			source = len(siblings)
			sourcePos = s.pos
			return nil
		}
		if s.id == m.target {
			anchor = len(siblings)
		}
		siblings = append(siblings, s)
		return nil
	})
	if err != nil {
		return 0, err
	}

	idx := int(min(m.position, int64(len(siblings))))
	switch m.kind {
	case "up", "down":
		if source < 0 {
			return 0, fail(404, "页面不存在")
		}
		if m.kind == "up" {
			idx = max(0, source-1)
		} else {
			idx = min(len(siblings), source+1)
		}
	case "before", "after":
		if anchor < 0 {
			return 0, fail(404, "目标页面不存在")
		}
		idx = anchor
		if m.kind == "after" {
			idx++
		}
	case "inside":
		idx = len(siblings)
	}

	// A stale step at the boundary or a drop back in place must not
	// consume the reserved slots of pages waiting in the trash.
	if m.kind != "" && idx == source {
		return sourcePos, nil
	}

	// Compact only the destination. Leave trash and other groups alone.
	// The caller writes the moved page once, together with its new parent.
	var ids []string
	var positions []int64
	for i, page := range siblings {
		pos := int64(i + 1)
		if i >= idx {
			pos++
		}
		if pos != page.pos {
			ids = append(ids, page.id)
			positions = append(positions, pos)
		}
	}
	if len(ids) > 0 {
		_, err = tx.Exec(ctx, `UPDATE pages p SET position=s.pos
            FROM unnest($1::text[]::uuid[], $2::bigint[]) s(id,pos) WHERE p.id=s.id`, ids, positions)
	}
	return int64(idx + 1), err
}
