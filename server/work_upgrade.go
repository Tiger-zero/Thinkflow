package server

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// The work release forked after 001. Its 003 already installed daily dates,
// and 004 is identical to 021. Map only those equivalent objects, atomically
// with all main migrations. Preserve the original ledger and user data.
func bridgeWorkSchema(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `DO $migration$
  BEGIN
    IF EXISTS(SELECT FROM schema_migrations WHERE name='003_page_creation.sql')
       AND NOT EXISTS(SELECT FROM schema_migrations WHERE name='002_daily_pages.sql') THEN
        ALTER INDEX pages_daily RENAME TO pages_daily_date;
        INSERT INTO schema_migrations(name) VALUES('002_daily_pages.sql');
    END IF;
    IF EXISTS(SELECT FROM schema_migrations WHERE name='004_page_sharing.sql')
       AND NOT EXISTS(SELECT FROM schema_migrations WHERE name='021_named_sharing.sql') THEN
        PERFORM id FROM active_page_shares LIMIT 0;
        INSERT INTO schema_migrations(name) VALUES('021_named_sharing.sql');
    END IF;
  END $migration$`)
	return err
}
