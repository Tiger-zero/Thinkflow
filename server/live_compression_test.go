package server

import (
	"bytes"
	"strings"
	"testing"
)

func TestLiveCompressionUpgrade(t *testing.T) {
	a := testApp(t)
	ctx := t.Context()
	id := newPagesClient(t, a).create(t, "协作升级", nil)
	// Start with a pending edit in the previous format, even on hosts
	// whose default codec is already LZ4.
	backupSQL(t, a, `DELETE FROM schema_migrations WHERE name='017_live_compression.sql';
		ALTER TABLE live_documents ALTER COLUMN state SET COMPRESSION pglz,
			ALTER COLUMN pending SET COMPRESSION pglz`)
	state := bytes.Repeat([]byte{0, 255, 1, 42}, 65536)
	doc := liveDoc(strings.Repeat("升级前的修改", 10000))
	var file uint32
	var xmin, want string
	err := a.db.QueryRow(ctx, `INSERT INTO live_documents(page_id,seq,state,pending,guest)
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
		FROM live_documents WHERE page_id=$1`, id, state, doc, file, xmin).Scan(&unchanged)
	if err != nil || !unchanged {
		t.Fatal("migration rewrote the table or changed the pending edit", err)
	}
	backupSQL(t, a, `UPDATE live_documents SET seq=seq+1,state=$2,
		pending=jsonb_set(pending,'{content,0,content,0,text}',to_jsonb($3::text),false)
		WHERE page_id=$1`, id, append(state, 1), strings.Repeat("升级后的修改", 10000))
	var stateCodec, pendingCodec string
	err = a.db.QueryRow(ctx, `SELECT pg_column_compression(state),pg_column_compression(pending)
		FROM live_documents WHERE page_id=$1`, id).Scan(&stateCodec, &pendingCodec)
	if err != nil {
		t.Fatal(err)
	}
	if stateCodec != want || pendingCodec != want {
		t.Fatalf("new state and pending codecs = %q, %q, want both %q", stateCodec, pendingCodec, want)
	}
}
