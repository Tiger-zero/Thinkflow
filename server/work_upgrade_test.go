package server

import (
	"testing"

	"github.com/Tiger-zero/New_Level/migrations"
)

// Reproduce the overlapping schema from work. The upgrade must preserve its
// data and add the main collaboration schema exactly once.
func TestWorkSchemaUpgrade(t *testing.T) {
	a := testEmptyApp(t)
	ctx := t.Context()
	apply := func(name string) {
		t.Helper()
		sql, err := migrations.SQL.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		backupSQL(t, a, string(sql))
	}
	apply("001_thinkflow.sql")
	backupSQL(t, a, `CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz DEFAULT now());
 INSERT INTO schema_migrations(name) VALUES('001_thinkflow.sql'),('002_page_links.sql'),('003_page_creation.sql'),('004_page_sharing.sql');
 ALTER TABLE users ADD COLUMN time_zone text NOT NULL DEFAULT 'Asia/Shanghai';
 ALTER TABLE pages ADD COLUMN is_template boolean NOT NULL DEFAULT false, ADD COLUMN daily_date date, ADD COLUMN link_index_version integer;
 CREATE UNIQUE INDEX pages_daily ON pages(owner_id,daily_date) WHERE daily_date IS NOT NULL`)
	apply("021_named_sharing.sql")
	backupSQL(t, a, `INSERT INTO users(username,password_hash,time_zone,sharing_enabled) VALUES ('owner','test','America/New_York',true);
 INSERT INTO pages(owner_id,title,position,is_template,daily_date) SELECT id,'daily',1,true,'2026-02-03' FROM users;
 INSERT INTO page_versions(page_id,version,doc) SELECT id,1,'{"type":"doc","content":[{"type":"paragraph"}]}' FROM pages;
 INSERT INTO users(username,password_hash,is_reader) VALUES ('reader','test',true);
 INSERT INTO page_shares(page_id,reader_id,expires_at) SELECT p.id,u.id,now()+interval '1 day' FROM pages p CROSS JOIN users u WHERE u.is_reader`)
	for range 2 {
		if err := a.migrate(ctx); err != nil {
			t.Fatal(err)
		}
	}
	var valid bool
	if err := a.db.QueryRow(ctx, `SELECT p.is_template AND p.daily_date='2026-02-03' AND u.time_zone='America/New_York'
   AND to_regclass('public.pages_daily_date') IS NOT NULL
   AND to_regclass('public.live_storage') IS NOT NULL
   AND EXISTS(SELECT FROM active_page_shares WHERE page_id=p.id)
   FROM pages p JOIN users u ON u.id=p.owner_id`).Scan(&valid); err != nil || !valid {
		t.Fatal("upgrade from work lost data", err)
	}
}
