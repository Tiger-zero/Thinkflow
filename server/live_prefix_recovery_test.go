package server

import (
	"bytes"
	"encoding/base64"
	"net/http/httptest"
	"os/exec"
	"reflect"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type prefixRecoveryRoom struct {
	app         *App
	owner       pagesClient
	node, guest shareClient
	page        pageSnapshot
	visitor     liveJoin
	state       string
	doc         editorNode
}

// Leave an acknowledged guest edit in storage without requesting a checkpoint.
// Each recovery path must work even if the process that accepted it disappears.
func newPrefixRecoveryRoom(t *testing.T) prefixRecoveryRoom {
	t.Helper()
	a, owner, node, _ := liveApp(t)
	page := parsePageResult[pageSnapshot](t, owner.call(t, "POST", "pages", M{"title": "协作增量恢复"}, 201))
	guest := shareClient{api: node.api, token: grantLink(t, owner, page.ID, "write")}
	writer := node.connect(t, owner.call(t, "POST", "pages/"+page.ID+"/live", nil, 200))
	visitor := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
	send := func(header M, data []byte, seq int) {
		t.Helper()
		req := httptest.NewRequest("POST", "/api/live/internal", bytes.NewReader(binaryFrame(t, header, data)))
		req.Header.Set("Authorization", "Bearer "+node.token)
		req.Header.Set("Content-Type", liveBinary)
		w := httptest.NewRecorder()
		node.api.ServeHTTP(w, req)
		if w.Code != 200 || parsePageResult[liveJoin](t, w.Body.Bytes()).Seq != seq {
			t.Fatalf("commit %d: HTTP %d, %s", seq, w.Code, w.Body)
		}
	}
	ids := []string{uuid.NewString(), uuid.NewString()}
	tail := bytes.Repeat([]byte{0, 255, 42, 7}, 16384)
	base := append([]byte{1, 2}, tail...)
	prefix := []byte{3, 0, 4}
	send(M{"action": "commit", "room": writer.Room, "ticket": writer.Permit, "seq": 0,
		"doc": plainBody(ids, "旧内容", "保留段落")}, base, 1)
	const changed = "访客的修改🌿"
	send(M{"action": "commit", "room": visitor.Room, "ticket": visitor.Permit, "seq": 1,
		"paragraph":   M{"index": 0, "id": ids[0], "text": changed},
		"statePrefix": M{"baseBytes": 65538, "tailBytes": 65536, "stateBytes": 65539}}, prefix, 2)

	var dirty bool
	err := a.db.QueryRow(t.Context(), `SELECT state=$2 AND state_prefix=$3 AND tail_bytes=65536
		AND edits IS NOT NULL AND pending#>>'{content,0,content,0,text}'='旧内容'
		FROM live_storage WHERE page_id=$1`, page.ID, base, prefix).Scan(&dirty)
	if err != nil || !dirty {
		t.Fatal("expected an unmerged paragraph and state prefix", err)
	}
	a.live.discardIndexes([]string{visitor.Room})
	return prefixRecoveryRoom{app: a, owner: owner, node: node, guest: guest, page: page, visitor: visitor,
		state: base64.StdEncoding.EncodeToString(append(prefix, tail...)), doc: plainBody(ids, changed, "保留段落")}
}

func (r prefixRecoveryRoom) checkArchive(t *testing.T, a *App, keepRoom bool) {
	t.Helper()
	var ok bool
	err := a.db.QueryRow(t.Context(), `SELECT p.head_version=2 AND v.guest AND v.doc=$2::jsonb
		AND EXISTS (SELECT FROM blocks WHERE page_id=p.id AND ordinal=1 AND body='访客的修改🌿')
		AND EXISTS (SELECT FROM live_storage WHERE page_id=p.id)=$3
		FROM pages p JOIN page_versions v ON (v.page_id,v.version)=(p.id,p.head_version)
		WHERE p.id=$1`, r.page.ID, r.doc, keepRoom).Scan(&ok)
	if err != nil || !ok {
		t.Fatal("wrong history, index, guest attribution or room lifetime", err)
	}
}

func TestLivePrefixRecovery(t *testing.T) {
	t.Run("read before checkpoint", func(t *testing.T) {
		r := newPrefixRecoveryRoom(t)
		path := "pages/" + r.page.ID
		blocked := M{"baseVersion": 1, "baseInstanceId": r.page.InstanceID, "key": "legacy", "doc": liveDoc("旧客户端")}
		for name, raw := range map[string][]byte{
			"owner":    r.owner.call(t, "GET", path, nil, 200),
			"share":    r.guest.call(t, "GET", "share", nil, 200),
			"conflict": r.owner.call(t, "PUT", path+"/content", blocked, 409),
		} {
			got := parsePageResult[pageSnapshot](t, raw)
			if got.Version != 1 || !reflect.DeepEqual(parsePageResult[editorNode](t, got.Doc), r.doc) {
				t.Fatal(name, "lost the pending edit")
			}
		}
		ticket := parsePageResult[M](t, r.guest.call(t, "POST", "share/live", nil, 200))
		ticket["action"], ticket["stateOnly"] = "join", true
		join := parsePageResult[liveJoin](t, r.node.call(t, "POST", "live/internal", ticket, 200))
		if !join.Dirty || join.Seq != 2 || join.State != r.state || join.Doc != nil {
			t.Fatal("state-only reconnect lost the pending state")
		}
		join = r.node.connect(t, r.guest.call(t, "POST", "share/live", nil, 200))
		if !join.Dirty || join.Seq != 2 || join.State != r.state ||
			!reflect.DeepEqual(parsePageResult[editorNode](t, join.Doc), r.doc) {
			t.Fatal("legacy reconnect received mismatched text and state")
		}
		if _, err := r.app.reindex(t.Context()); err != nil {
			t.Fatal(err)
		}
		var indexed string
		err := r.app.db.QueryRow(t.Context(), "SELECT body FROM blocks WHERE page_id=$1 AND ordinal=1", r.page.ID).Scan(&indexed)
		if err != nil || indexed != "访客的修改🌿" {
			t.Fatal("reindex used stale text", indexed, err)
		}

		t.Setenv("THINKFLOW_TEMPLATE_COPY_V1", "1")
		r.owner.call(t, "PUT", "daily-settings", M{"templateId": r.page.ID}, 200)
		for route, input := range map[string]M{
			templateRoute: templateInput(r.page),
			"pages/today": {"date": "2031-05-05", "doc": liveDoc("备用模板")},
		} {
			copied := parsePageResult[pageMeta](t, r.owner.call(t, "POST", route, input, 201))
			got := parsePageResult[pageSnapshot](t, r.owner.call(t, "GET", "pages/"+copied.ID, nil, 200))
			content := parsePageResult[editorNode](t, got.Doc).Content
			if len(content) != 2 || !reflect.DeepEqual(content[0].Content, r.doc.Content[0].Content) ||
				!reflect.DeepEqual(content[1].Content, r.doc.Content[1].Content) {
				t.Fatal(route, "copied a stale template")
			}
		}
	})

	for _, mode := range []string{"restart", "standalone"} {
		t.Run(mode, func(t *testing.T) {
			r := newPrefixRecoveryRoom(t)
			a := r.app
			if mode == "standalone" {
				a.live = nil
			} else {
				live, err := newCollaboration(a.live.target.String(), liveTestSecret)
				if err != nil {
					t.Fatal(err)
				}
				a.live = live
			}
			ctx := t.Context()
			for range 2 {
				if err := a.maintenance(ctx, func(tx pgx.Tx) error { return a.recoverLive(ctx, tx) }); err != nil {
					t.Fatal(err)
				}
			}
			r.checkArchive(t, a, mode == "restart")
			if mode == "restart" {
				r.node.call(t, "POST", "live/internal", r.visitor.action("check", 2, nil), 403)
				join := r.node.connect(t, r.guest.call(t, "POST", "share/live", nil, 200))
				if join.Dirty || join.Version != 2 || join.Seq != 2 || join.Room != r.visitor.Room ||
					join.State != r.state || !reflect.DeepEqual(parsePageResult[editorNode](t, join.Doc), r.doc) {
					t.Fatal("restart lost the accepted snapshot or changed the room")
				}
			}
		})
	}

	t.Run("mismatched patch rolls back", func(t *testing.T) {
		r := newPrefixRecoveryRoom(t)
		ctx := t.Context()
		// Simulate an out-of-band change to the base. Never archive stale
		// prose, or clear the only copy of the confirmed edit on failure.
		backupSQL(t, r.app, `UPDATE live_storage
			SET pending=jsonb_set(pending,'{content,0,attrs,id}',to_jsonb(gen_random_uuid()))
			WHERE page_id=$1`, r.page.ID)
		r.node.call(t, "POST", "live/internal", r.visitor.action("checkpoint", 2, nil), 500)
		if err := r.app.maintenance(ctx, func(tx pgx.Tx) error { return r.app.recoverLive(ctx, tx) }); err == nil {
			t.Fatal("recovery accepted a patch for a different paragraph")
		}
		var intact bool
		err := r.app.db.QueryRow(ctx, `SELECT head_version=1 AND seq=2 AND state_prefix IS NOT NULL
			AND guest AND pending IS NOT NULL AND edits#>>'{0,1}'='访客的修改🌿'
			FROM pages JOIN live_storage ON page_id=id WHERE page_id=$1`, r.page.ID).Scan(&intact)
		if err != nil || !intact {
			t.Fatal("failed checkpoint consumed the pending edit", err)
		}
	})

	t.Run("revoke", func(t *testing.T) {
		r := newPrefixRecoveryRoom(t)
		r.owner.call(t, "DELETE", "pages/"+r.page.ID+"/share", nil, 200)
		r.checkArchive(t, r.app, false)
		r.guest.call(t, "GET", "share", nil, 404)
		r.node.call(t, "POST", "live/internal", r.visitor.action("check", 2, nil), 403)
	})

	t.Run("restore history", func(t *testing.T) {
		r := newPrefixRecoveryRoom(t)
		path := "pages/" + r.page.ID + "/history/"
		input := M{"baseVersion": 1, "baseInstanceId": r.page.InstanceID, "key": "restore"}
		for range 2 {
			got := parsePageResult[pageSnapshot](t, r.owner.call(t, "POST", path+"1/restore", input, 200))
			if got.Version != 3 {
				t.Fatal("restore must archive the dirty edit exactly once", got.Version)
			}
		}
		saved := parsePageResult[liveJoin](t, r.owner.call(t, "GET", path+"2", nil, 200))
		if !saved.Guest || !reflect.DeepEqual(parsePageResult[editorNode](t, saved.Doc), r.doc) {
			t.Fatal("restore discarded the guest edit")
		}
		r.node.call(t, "POST", "live/internal", r.visitor.action("check", 2, nil), 403)
		join := r.node.connect(t, r.guest.call(t, "POST", "share/live", nil, 200))
		if join.Room == r.visitor.Room || join.Seq != 0 || join.State != "" || join.Version != 3 {
			t.Fatal("restore exposed the old collaborative state")
		}
	})

	t.Run("backup", func(t *testing.T) {
		for _, tool := range []string{"pg_dump", "pg_restore"} {
			if _, err := exec.LookPath(tool); err != nil {
				t.Skip("install PostgreSQL client tools for backup tests")
			}
		}
		r := newPrefixRecoveryRoom(t)
		id, err := r.app.performBackup(t.Context(), false, "", nil)
		if err != nil {
			t.Fatal(err)
		}
		target := testEmptyApp(t)
		target.backupDir, target.live = r.app.backupDir, r.app.live
		if err = target.backupCommand(t.Context(), []string{"restore", id}); err != nil {
			t.Fatal(err)
		}
		r.checkArchive(t, target, false)
		old := shareClient{api: target.routes(nil), token: r.guest.token}
		old.call(t, "GET", "share", nil, 404)
		old.call(t, "POST", "share/live", nil, 404)
	})
}
