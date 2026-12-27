package server

import (
	"encoding/json"
	"runtime"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// Shape a canonical snapshot using the same encoding sent on the wire. The
// first block remains small so a following paragraph patch can hit at the cap.
func cacheSnapshot(t *testing.T, count, size int) editorNode {
	t.Helper()
	ids := make([]string, count)
	texts := make([]string, count)
	for i := range ids {
		ids[i], texts[i] = uuid.NewString(), "a"
	}
	doc := plainBody(ids, texts...)
	if size > 0 {
		raw, err := json.Marshal(doc)
		if err != nil || len(raw) > size {
			t.Fatal("invalid cache fixture", len(raw), err)
		}
		doc.Content[count-1].Content[0].Text += strings.Repeat("x", size-len(raw))
	}
	return doc
}

func TestLiveCacheLimits(t *testing.T) {
	for _, tc := range []struct {
		name        string
		count, size int
	}{
		{"bytes", 2, 2 << 20},
		{"blocks", 10000, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, owner, node, _ := liveApp(t)
			id := owner.create(t, "缓存边界", nil)
			guest := shareClient{api: node.api, token: grantLink(t, owner, id, "write")}
			writer := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
			send := func(seq int, doc editorNode) {
				t.Helper()
				node.call(t, "POST", "live/internal", writer.action("commit", seq, doc), 200)
			}
			doc := cacheSnapshot(t, tc.count, tc.size)
			send(0, doc)
			prior := a.live.previousIndex(writer.Room, 1)
			if prior == nil || len(prior.blocks) != tc.count || (tc.size > 0 && prior.plainSize != tc.size) {
				t.Fatal("miss at inclusive cache limit")
			}
			i := 0
			b := liveRequest{paragraph: &liveParagraph{Index: &i, ID: doc.Content[0].Attrs["id"].(string), Text: "b"}}
			if !b.applyParagraph(prior) {
				t.Fatal("patch missed cached snapshot")
			}
			if tc.size > 0 {
				doc.Content[1].Content[0].Text += "x"
			} else {
				doc.Content = append(doc.Content, cacheSnapshot(t, 1, 0).Content[0])
			}
			send(1, doc)
			if a.live.previousIndex(writer.Room, 2) != nil || a.live.previousIndex(writer.Room, 1) != nil {
				t.Error("oversized commit retained a new or stale index")
			}
			node.call(t, "POST", "live/internal", writer.action("checkpoint", 1, nil), 409)
			for range 2 {
				got := parsePageResult[liveJoin](t, node.call(t, "POST", "live/internal", writer.action("checkpoint", 2, nil), 200))
				if got.Version != 2 || got.Seq != 2 {
					t.Fatal("duplicate archive or stale sequence")
				}
			}
			var saved editorNode
			var guestEdit bool
			err := a.db.QueryRow(t.Context(), "SELECT doc,guest FROM page_versions WHERE page_id=$1 AND version=2", id).Scan(&saved, &guestEdit)
			if err != nil || !guestEdit || len(saved.Content) != len(doc.Content) || saved.Content[1].Content[0].Text != doc.Content[1].Content[0].Text {
				t.Fatal("oversized snapshot or guest attribution lost", err)
			}
		})
	}
}

func TestLiveCacheRevocation(t *testing.T) {
	a, owner, node, _ := liveApp(t)
	id := owner.create(t, "撤权", nil)
	guest := shareClient{api: node.api, token: grantLink(t, owner, id, "write")}
	writer := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
	node.call(t, "POST", "live/internal", writer.action("commit", 0, cacheSnapshot(t, 1, 0)), 200)
	if a.live.previousIndex(writer.Room, 1) == nil {
		t.Fatal("missing committed index")
	}
	grantLink(t, owner, id, "read")
	node.call(t, "POST", "live/internal", writer.action("commit", 1, liveDoc("撤权后")), 403)
	if a.live.previousIndex(writer.Room, 1) != nil {
		t.Fatal("revoked room retained an index")
	}
}

func TestLiveCacheFifthRoom(t *testing.T) {
	c := &collaboration{}
	heap := func() int64 {
		runtime.GC()
		var stats runtime.MemStats
		runtime.ReadMemStats(&stats)
		return int64(stats.HeapAlloc)
	}
	start := heap()
	for i, room := range []string{"a", "b", "c", "d", "e"} {
		raw, err := json.Marshal(cacheSnapshot(t, 10000, 2<<20))
		if err != nil {
			t.Fatal(err)
		}
		b := liveRequest{Doc: raw, State: []byte{1}}
		if err := b.inspect(false); err != nil {
			t.Fatal(err)
		}
		c.stageIndex(roomIndex{room: room, seq: 1, blocks: b.checked.blocks, plainSize: b.plainSize})(true)
		if i >= 3 {
			t.Logf("rooms inserted=%d, post-GC heap delta=%d B", i+1, heap()-start)
		}
	}
	if c.previousIndex("a", 1) != nil {
		t.Fatal("oldest room survived eviction")
	}
	for _, room := range []string{"b", "c", "d", "e"} {
		r := c.previousIndex(room, 1)
		if r == nil || r.plainSize != 2<<20 || len(r.blocks) != 10000 {
			t.Fatal("missing retained room")
		}
	}
	c.discardIndexes([]string{"b", "c", "d", "e"})
	t.Logf("rooms retired, post-GC heap delta=%d B", heap()-start)
	runtime.KeepAlive(c)
}

// Page locks order writes, but the caller may be descheduled between the
// database commit and publishing its index.
func TestLiveCacheDelayedPublication(t *testing.T) {
	// The oversized write committed before the next writer acquired the
	// page lock, but its callback runs after the next transaction ends.
	for _, committed := range []bool{false, true} {
		cache := &collaboration{}
		blocks := []indexedBlock{{Body: "x"}}
		cache.stageIndex(roomIndex{room: "r", seq: 1, blocks: blocks})(true)
		cache.stageIndex(roomIndex{room: "other", seq: 1, blocks: blocks})(true)
		oversized := cache.stageIndex(roomIndex{room: "r", seq: 2})
		cache.stageIndex(roomIndex{room: "r", seq: 3, blocks: blocks})(committed)
		oversized(true)
		if cache.previousIndex("r", 1) != nil || cache.previousIndex("r", 2) != nil {
			t.Fatalf("late oversized commit retained stale index (later commit=%t)", committed)
		}
		if (cache.previousIndex("r", 3) != nil) != committed || cache.previousIndex("other", 1) == nil {
			t.Fatalf("wrong surviving indexes (later commit=%t)", committed)
		}
	}

	c := &collaboration{}
	begin := func(seq int64) func(bool) {
		return c.stageIndex(roomIndex{room: "r", seq: seq, blocks: []indexedBlock{{Body: "x"}}})
	}
	first, second := begin(1), begin(2)
	second(true)
	first(true)
	begin(3)(false)
	if c.previousIndex("r", 2) == nil {
		t.Fatal("late or rolled-back write displaced committed index")
	}
	late := begin(3)
	c.stageIndex(roomIndex{room: "r", seq: 4})(true)
	late(true)
	if c.previousIndex("r", 3) != nil || c.previousIndex("r", 2) != nil {
		t.Fatal("oversized write resurrected old index")
	}
	late = begin(5)
	c.discardIndexes([]string{"r"})
	late(true)
	if c.previousIndex("r", 5) != nil {
		t.Fatal("late write resurrected retired room")
	}
}
