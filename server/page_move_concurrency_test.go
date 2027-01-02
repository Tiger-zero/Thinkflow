package server

import (
	"strings"
	"sync"
	"testing"
)

func TestPageMoveConcurrency(t *testing.T) {
	app := testApp(t)
	type operation struct {
		method, id string
		body       M
	}
	move := func(id, kind, target string) operation {
		m := M{"kind": kind}
		if target != "" {
			m["targetId"] = target
		}
		return operation{"PATCH", id, M{"move": m}}
	}
	run := func(c pagesClient, first, second operation) [2]int {
		var codes [2]int
		var wg sync.WaitGroup
		start := make(chan struct{})
		for i, op := range []operation{first, second} {
			wg.Go(func() {
				<-start
				codes[i] = c.request(op.method, "pages/"+op.id, op.body).Code
			})
		}
		close(start)
		wg.Wait()
		return codes
	}
	children := func(t *testing.T, c pagesClient, parent string) string {
		t.Helper()
		var order []string
		for _, p := range parsePageResult[[]pageMeta](t, c.call(t, "GET", "pages", nil, 200)) {
			if p.ParentID != nil && *p.ParentID == parent && p.DeletedAt == nil {
				order = append(order, p.Title)
				if p.Position != int64(len(order)) {
					t.Fatalf("position of %s = %d, want %d", p.Title, p.Position, len(order))
				}
			}
		}
		return strings.Join(order, "")
	}
	t.Run("two steps on one page", func(t *testing.T) {
		c := newPagesClient(t, app)
		parent := c.create(t, "目录", nil)
		for _, title := range []string{"A", "B", "C"} {
			c.create(t, title, parent)
		}
		up := move(c.create(t, "D", parent), "up", "")
		if codes := run(c, up, up); codes != [2]int{200, 200} {
			t.Fatal(codes)
		}
		if got := children(t, c, parent); got != "ADBC" {
			t.Fatalf("two up actions produced %q", got)
		}
	})
	t.Run("two insertions before one target", func(t *testing.T) {
		c := newPagesClient(t, app)
		parent := c.create(t, "目录", nil)
		c.create(t, "A", parent)
		b := c.create(t, "B", parent)
		x, y := c.create(t, "X", nil), c.create(t, "Y", nil)
		if codes := run(c, move(x, "before", b), move(y, "before", b)); codes != [2]int{200, 200} {
			t.Fatal(codes)
		}
		if got := children(t, c, parent); got != "AXYB" && got != "AYXB" {
			t.Fatalf("unexpected insertion order %q", got)
		}
	})
	t.Run("mutual containment", func(t *testing.T) {
		c := newPagesClient(t, app)
		x, y := c.create(t, "X", nil), c.create(t, "Y", nil)
		switch codes := run(c, move(x, "inside", y), move(y, "inside", x)); codes {
		case [2]int{200, 400}:
			if children(t, c, y) != "X" || children(t, c, x) != "" {
				t.Fatal("expected Y → X")
			}
		case [2]int{400, 200}:
			if children(t, c, x) != "Y" || children(t, c, y) != "" {
				t.Fatal("expected X → Y")
			}
		default:
			t.Fatal(codes)
		}
	})
	t.Run("delete destination while moving inside", func(t *testing.T) {
		c := newPagesClient(t, app)
		x, y := c.create(t, "X", nil), c.create(t, "Y", nil)
		codes := run(c, move(x, "inside", y), operation{"DELETE", y, nil})
		switch codes {
		case [2]int{200, 200}: // Move committed first, so deletion includes X.
			c.call(t, "GET", "pages/"+x, nil, 404)
		case [2]int{404, 200}:
			c.call(t, "GET", "pages/"+x, nil, 200)
		default:
			t.Fatal(codes)
		}
		c.call(t, "POST", "pages/"+y+"/restore", nil, 200)
		p := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+x, nil, 200))
		if codes[0] == 200 && (p.ParentID == nil || *p.ParentID != y) || codes[0] == 404 && p.ParentID != nil {
			t.Fatalf("restored tree inconsistent with move status %d", codes[0])
		}
	})
}
