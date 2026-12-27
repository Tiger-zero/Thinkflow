package server

import (
	"bytes"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestLivePrefixFrames(t *testing.T) {
	read := func(desc M, n int, full bool) error {
		header := M{"action": "commit", "seq": 1, "statePrefix": desc}
		if full {
			header["doc"] = liveDoc("正文")
		} else {
			header["paragraph"] = M{"id": uuid.NewString(), "index": 0, "text": "更新"}
		}
		req := httptest.NewRequest("POST", "/", bytes.NewReader(binaryFrame(t, header, make([]byte, n))))
		req.Header.Set("Content-Type", liveBinary)
		var b liveRequest
		return b.read(req)
	}
	valid := M{"baseBytes": 65538, "stateBytes": 65539, "tailBytes": 65536}
	if err := read(valid, 3, false); err != nil {
		t.Fatal(err)
	}
	if read(valid, 3, true) == nil || read(valid, 2, false) == nil || read(valid, 4, false) == nil {
		t.Fatal("accepted wrong body or full document")
	}
	for _, bad := range []M{
		{}, {"baseBytes": 65536, "stateBytes": 65539, "tailBytes": 65536},
		{"baseBytes": 65538, "stateBytes": 65538, "tailBytes": 65535},
		{"baseBytes": 65538, "stateBytes": 65539, "tailBytes": 65536, "other": 1},
		{"baseBytes": 1048577, "stateBytes": 65539, "tailBytes": 65536},
		{"baseBytes": 1048576, "stateBytes": 1048577, "tailBytes": 1048574},
	} {
		if read(bad, 3, false) == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	if read(M{"baseBytes": 65538, "stateBytes": 65536 + 16385, "tailBytes": 65536}, 16385, false) == nil {
		t.Fatal("oversize prefix")
	}
}

func TestLivePrefixCommit(t *testing.T) {
	a, owner, node, _ := liveApp(t)
	ctx := t.Context()
	id := owner.create(t, "增量持久化", nil)
	grantLink(t, owner, id, "write")
	editor := node.connect(t, owner.call(t, "POST", "pages/"+id+"/live", nil, 200))
	ids := make([]string, 10)
	texts := make([]string, len(ids))
	for i := range ids {
		ids[i] = uuid.NewString()
		texts[i] = "原文"
	}
	tail := bytes.Repeat([]byte{32, 0, 255, 1}, 16384)
	base := append([]byte{1, 0}, tail...)
	state := base
	seq := 0
	send := func(header M, state []byte, status int) M {
		t.Helper()
		header["action"] = "commit"
		header["ticket"] = editor.Permit
		header["room"] = editor.Room
		req := httptest.NewRequest("POST", "/api/live/internal", bytes.NewReader(binaryFrame(t, header, state)))
		req.Header.Set("Content-Type", liveBinary)
		req.Header.Set("Authorization", "Bearer "+node.token)
		w := httptest.NewRecorder()
		node.api.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("got %d want %d: %s", w.Code, status, w.Body)
		}
		return parsePageResult[M](t, w.Body.Bytes())
	}
	seed := func() {
		t.Helper()
		send(M{"seq": seq, "doc": plainBody(ids, texts...)}, state, 200)
		seq++
	}
	check := func(compact bool) {
		t.Helper()
		var current int
		var got []byte
		var doc editorNode
		var folded bool
		if err := a.db.QueryRow(ctx, `SELECT v.seq,v.state,v.pending,s.edits='{}'::jsonb
           FROM live_documents v JOIN live_storage s USING(page_id) WHERE v.page_id=$1`, id).Scan(&current, &got, &doc, &folded); err != nil {
			t.Fatal(err)
		}
		if current != seq || !bytes.Equal(got, state) || len(doc.Content) != len(texts) || folded != compact {
			t.Fatalf("seq=%d state length=%d folded=%t", current, len(got), folded)
		}
		for i, text := range texts {
			if doc.Content[i].Content[0].Text != text {
				t.Fatalf("stale paragraph %d", i)
			}
		}
	}
	header := func(i, n int, text string) M {
		return M{"seq": seq, "paragraph": M{"index": i, "id": ids[i], "text": text},
			"statePrefix": M{"tailBytes": len(tail), "baseBytes": len(state), "stateBytes": len(tail) + n}}
	}
	edit := func(i int, text string) {
		t.Helper()
		prefix := bytes.Repeat([]byte{byte(seq)}, seq+3)
		result := send(header(i, len(prefix), text), prefix, 200)
		seq++
		if result["seq"] != float64(seq) {
			t.Fatal(result)
		}
		state = append(prefix, tail...)
		texts[i] = text
	}
	original := plainBody(ids, texts...)
	seed()
	edit(1, "乙")
	edit(0, "甲")
	edit(1, "乙🌱")
	check(false)
	var intact bool
	if err := a.db.QueryRow(ctx, `SELECT state=$2 AND pending=$3 AND octet_length(state_prefix)=6
      FROM live_storage WHERE page_id=$1`, id, base, original).Scan(&intact); err != nil || !intact {
		t.Fatal("base rewritten", err)
	}
	// A legacy writer must not clear a projected pending value.
	if _, err := a.db.Exec(ctx, "UPDATE live_documents SET pending=NULL WHERE page_id=$1", id); err == nil {
		t.Fatal("old writer cleared pending")
	}
	stale := header(1, 1, "不能写入")
	stale["seq"] = seq - 1
	send(stale, []byte{1}, 409)
	mismatch := header(1, 1, "不能写入")
	mismatch["statePrefix"].(M)["baseBytes"] = len(state) + 1
	if r := send(mismatch, []byte{1}, 200); r["needDoc"] != true || r["seq"] != nil {
		t.Fatal("wrong base accepted", r)
	}
	// Same logical length, different split: the stored suffix cannot grow
	// into a previous prefix even when the new frame is well formed.
	mismatch = header(1, 2, "不能写入")
	mismatch["statePrefix"].(M)["tailBytes"] = len(tail) + 1
	if r := send(mismatch, []byte{1}, 200); r["needDoc"] != true || r["seq"] != nil {
		t.Fatal("wrong suffix accepted", r)
	}
	check(false)
	for i := 2; i < 9; i++ {
		edit(i, "换")
	}
	check(true)
	edit(0, strings.Repeat("字", 23000))
	check(true)
	edit(2, "归档前")
	check(false)
	for range 2 {
		node.call(t, "POST", "live/internal", editor.action("checkpoint", seq, nil), 200)
	}
	var exact bool
	if err := a.db.QueryRow(ctx, `SELECT state=$2 AND pending IS NULL AND state_prefix IS NULL
        AND edits='{}' AND (SELECT doc=$3 FROM page_versions WHERE page_id=$1 AND version=2)
        FROM live_storage WHERE page_id=$1`, id, state, plainBody(ids, texts...)).Scan(&exact); err != nil || !exact {
		t.Fatal("checkpoint lost edits", err)
	}
	edit(3, "归档后")
	check(false)
	// A full-state paragraph must fold older edits before applying its own.
	full := header(4, 2, "正常编码")
	delete(full, "statePrefix")
	state = append([]byte{9, 9}, tail...)
	send(full, state, 200)
	seq++
	texts[4] = "正常编码"
	check(true)
	edit(2, "再改")
	check(false)
	a.live.discardIndexes([]string{editor.Room})
	if result := send(header(0, 1, "冷缓存"), []byte{5}, 200); result["needDoc"] != true || result["seq"] != nil {
		t.Fatal(result)
	}
	check(false)
	seed()
	check(true)
}
