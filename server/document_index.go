package server

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Keep the current block index and asset ownership check in the caller's
// transaction, both on a new version and when rebuilding from stored heads.
func indexDocument(ctx context.Context, tx pgx.Tx, id, owner string, index documentIndex) error {
	if len(index.assets) > 0 {
		var count int
		err := tx.QueryRow(ctx, `SELECT count(*) FROM assets WHERE owner_id=$1 AND id=ANY($2::text[]::uuid[])`, owner, index.assets).Scan(&count)
		if err != nil {
			return err
		}
		if count != len(index.assets) {
			return fail(400, "引用了不可用的附件")
		}
	}
	ids := make([]string, len(index.blocks))
	for i, b := range index.blocks {
		ids[i] = b.ID
	}
	if _, err := tx.Exec(ctx, `DELETE FROM blocks WHERE page_id=$1 AND NOT (id=ANY($2::text[]::uuid[]))`, id, ids); err != nil {
		return err
	}
	// Update only changed blocks to avoid rewriting the trigram index for
	// every paragraph on every save. Foreign block IDs must never be stolen.
	_, err := tx.Exec(ctx, `WITH input AS (
        SELECT (value->>'id')::uuid AS id,ord::int AS ordinal,value->>'type' AS type,value->>'body' AS body
        FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS b(value,ord)
      ), changed AS (
        UPDATE blocks b SET ordinal=i.ordinal,type=i.type,body=i.body FROM input i
        WHERE b.id=i.id AND b.page_id=$1
          AND (b.ordinal,b.type,b.body) IS DISTINCT FROM (i.ordinal,i.type,i.body)
      )
      INSERT INTO blocks(id,page_id,ordinal,type,body)
      SELECT i.id,$1,i.ordinal,i.type,i.body FROM input i
      WHERE NOT EXISTS (SELECT 1 FROM blocks b WHERE b.page_id=$1 AND b.id=i.id)`, id, index.blocks)
	var dbErr *pgconn.PgError
	if errors.As(err, &dbErr) && dbErr.Code == "23505" {
		return fail(400, "块 ID 已被其他文档占用")
	}
	if err != nil {
		return err
	}
	return replacePageLinks(ctx, tx, id, index.links)
}

func loadHeadIndex(ctx context.Context, tx pgx.Tx, id string) (documentIndex, error) {
	var raw json.RawMessage
	err := tx.QueryRow(ctx, `SELECT doc FROM page_versions JOIN pages ON (page_id, page_versions.version)=(id,pages.head_version) WHERE id=$1`, id).Scan(&raw)
	if err != nil {
		return documentIndex{}, err
	}
	doc, err := inspectDocument(raw, false)
	return doc.index, err
}

// Rebuild current blocks and links for every page, including pages in the trash.
// Version-specific asset references belong to their immutable snapshots.
func (a *App) reindex(ctx context.Context) (int, error) {
	var count int
	err := a.maintenance(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "LOCK TABLE pages IN SHARE ROW EXCLUSIVE MODE"); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, "SELECT id,owner_id FROM pages ORDER BY id")
		if err != nil {
			return err
		}
		type pageRef struct{ ID, Owner string }
		pages, err := pgx.CollectRows(rows, pgx.RowToStructByPos[pageRef])
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "DELETE FROM page_links; DELETE FROM blocks"); err != nil {
			return err
		}
		for _, page := range pages {
			index, err := loadHeadIndex(ctx, tx, page.ID)
			if err != nil {
				return err
			}
			if err := indexDocument(ctx, tx, page.ID, page.Owner, index); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, "UPDATE pages SET link_index_version=head_version WHERE link_index_version IS DISTINCT FROM head_version"); err != nil {
			return err
		}
		count = len(pages)
		return nil
	})
	return count, err
}
