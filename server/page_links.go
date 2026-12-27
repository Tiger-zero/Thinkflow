package server

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// The caller owns the source page lock. Do not look up targets while writing:
// their absence is temporary during a rebuild and must not change save behavior.
func replacePageLinks(ctx context.Context, tx pgx.Tx, id string, links []pageLink) error {
	if len(links) == 0 {
		_, err := tx.Exec(ctx, "DELETE FROM page_links WHERE source_page_id=$1", id)
		return err
	}
	_, err := tx.Exec(ctx, `WITH input AS (
        SELECT * FROM jsonb_to_recordset($2::jsonb)
          AS i(source_block_id uuid,target_page_id uuid,target_block_id uuid)
        WHERE target_page_id <> $1
      ), removed AS (
        DELETE FROM page_links l WHERE source_page_id=$1 AND NOT EXISTS (
          SELECT FROM input i WHERE i.source_block_id=l.source_block_id
            AND i.target_page_id=l.target_page_id
            AND i.target_block_id IS NOT DISTINCT FROM l.target_block_id
        )
      )
      INSERT INTO page_links(source_page_id,source_block_id,target_page_id,target_block_id)
      SELECT $1,source_block_id,target_page_id,target_block_id FROM input
      ON CONFLICT DO NOTHING`, id, links)
	return err
}

// One transaction per stale head. A concurrent save either finishes first and
// clears the pending flag, or waits and replaces the backfilled links itself.
func (a *App) backfillPageLinks(ctx context.Context) error {
	for {
		var complete bool
		err := a.write(ctx, func(tx pgx.Tx) error {
			var id string
			err := tx.QueryRow(ctx, `SELECT id FROM pages WHERE link_index_version IS DISTINCT FROM head_version
                ORDER BY owner_id,id LIMIT 1 FOR UPDATE`).Scan(&id)
			if errors.Is(err, pgx.ErrNoRows) {
				complete = true
				return nil
			}
			if err != nil {
				return err
			}
			index, err := loadHeadIndex(ctx, tx, id)
			if err != nil {
				return err
			}
			if err := replacePageLinks(ctx, tx, id, index.links); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, "UPDATE pages SET link_index_version=head_version WHERE id=$1", id)
			return err
		})
		if complete || err != nil {
			return err
		}
	}
}
