package server

import (
	"bytes"
	"io/fs"
	"strings"
	"testing"

	"github.com/Tiger-zero/New_Level/migrations"
	"github.com/google/uuid"
)

// Upgrade a real 017 room in place, without checkpointing its last guest edit.
func TestLivePendingUpgradeFrom017(t *testing.T) {
	a := testEmptyApp(t)
	ctx := t.Context()
	backupSQL(t, a, "CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
	names, err := fs.Glob(migrations.SQL, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		if name > "017_live_compression.sql" {
			break
		}
		sql, err := migrations.SQL.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		backupSQL(t, a, string(sql))
		backupSQL(t, a, "INSERT INTO schema_migrations(name) VALUES($1)", name)
	}
	backupSQL(t, a, "INSERT INTO users(username,password_hash) VALUES('legacy','test')")
	id := uuid.NewString()
	seedLegacyPages(t, a, id)
	state := bytes.Repeat([]byte{0, 255, 42, 1}, 32768)
	doc := liveDoc(strings.Repeat("访客尚未归档的修改", 5000))
	backupSQL(t, a, `INSERT INTO live_documents(page_id,seq,state,pending,guest)
		VALUES($1,17,$2,$3,true)`, id, state, doc)
	var generation, stateCodec, pendingCodec string
	err = a.db.QueryRow(ctx, `SELECT generation,pg_column_compression(state),pg_column_compression(pending)
		FROM live_documents WHERE page_id=$1`, id).Scan(&generation, &stateCodec, &pendingCodec)
	if err != nil {
		t.Fatal(err)
	}
	if err = a.migrate(ctx); err != nil {
		t.Fatal(err)
	}
	// Even PostgreSQL's automatically updatable view columns and DELETE
	// must reject legacy writes rather than lose a pending room.
	for _, legacy := range []string{
		"UPDATE live_documents SET pending=NULL,guest=false,asset_ids='{}' WHERE page_id=$1",
		"UPDATE live_documents SET seq=seq+1 WHERE page_id=$1",
		"DELETE FROM live_documents WHERE page_id=$1",
	} {
		if _, err = a.db.Exec(ctx, legacy, id); err == nil {
			t.Fatalf("accepted legacy write: %s", legacy)
		}
	}
	var preserved bool
	err = a.db.QueryRow(ctx, `SELECT v.generation=$2 AND v.seq=17 AND v.guest AND v.state=$3 AND v.pending=$4
		AND s.state_prefix IS NULL AND s.tail_bytes IS NULL AND s.edits='{}'
		AND pg_column_compression(s.state)=$5 AND pg_column_compression(s.pending)=$6
		FROM live_documents v JOIN live_storage s USING(page_id) WHERE v.page_id=$1`,
		id, generation, state, doc, stateCodec, pendingCodec).Scan(&preserved)
	if err != nil || !preserved {
		t.Fatal("migration changed the room, guest edit or compression", err)
	}
}

func TestLiveCompressionUpgrade(t *testing.T) {
	a := testApp(t)
	ctx := t.Context()
	id := newPagesClient(t, a).create(t, "协作升级", nil)
	// Start with a pending edit in the previous format, even on hosts
	// whose default codec is already LZ4.
	backupSQL(t, a, `DELETE FROM schema_migrations WHERE name='019_storage_compression.sql';
		ALTER TABLE live_storage ALTER COLUMN state SET COMPRESSION pglz,
			ALTER COLUMN pending SET COMPRESSION pglz`)
	state := bytes.Repeat([]byte{0, 255, 1, 42}, 65536)
	doc := liveDoc(strings.Repeat("升级前的修改", 10000))
	var file uint32
	var xmin, want string
	err := a.db.QueryRow(ctx, `INSERT INTO live_storage(page_id,seq,state,pending,guest)
		VALUES($1,1,$2,$3,true) RETURNING pg_relation_filenode(tableoid),xmin::text,
		(SELECT CASE WHEN 'lz4'=ANY(enumvals) THEN 'lz4' ELSE 'pglz' END
		 FROM pg_settings WHERE name='default_toast_compression')`, id, state, doc).Scan(&file, &xmin, &want)
	if err != nil {
		t.Fatal(err)
	}
	if err = a.migrate(ctx); err != nil {
		t.Fatal(err)
	}
	var unchanged bool
	err = a.db.QueryRow(ctx, `SELECT pg_relation_filenode(tableoid)=$4 AND xmin::text=$5
		AND seq=1 AND state=$2 AND pending=$3 AND guest
		AND pg_column_compression(state)='pglz' AND pg_column_compression(pending)='pglz'
		FROM live_storage WHERE page_id=$1`, id, state, doc, file, xmin).Scan(&unchanged)
	if err != nil || !unchanged {
		t.Fatal("migration rewrote the table or changed the pending edit", err)
	}
	backupSQL(t, a, `UPDATE live_storage SET seq=seq+1,state=$2,
		pending=jsonb_set(pending,'{content,0,content,0,text}',to_jsonb($3::text),false)
		WHERE page_id=$1`, id, append(state, 1), strings.Repeat("升级后的修改", 10000))
	var stateCodec, pendingCodec string
	err = a.db.QueryRow(ctx, `SELECT pg_column_compression(state),pg_column_compression(pending)
		FROM live_storage WHERE page_id=$1`, id).Scan(&stateCodec, &pendingCodec)
	if err != nil {
		t.Fatal(err)
	}
	if stateCodec != want || pendingCodec != want {
		t.Fatalf("new state and pending codecs = %q, %q, want both %q", stateCodec, pendingCodec, want)
	}
}
