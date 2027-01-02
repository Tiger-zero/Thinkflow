package server

import (
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestPageMove(t *testing.T) {
	app := testApp(t)
	c := newPagesClient(t, app)
	a, b, d := c.create(t, "A", nil), c.create(t, "B", nil), c.create(t, "D", nil)
	x, y := c.create(t, "X", b), c.create(t, "Y", b)
	child := c.create(t, "Z", x)
	move := func(id, kind, target string) {
		t.Helper()
		m := M{"kind": kind}
		if target != "" {
			m["targetId"] = target
		}
		c.call(t, "PATCH", "pages/"+id, M{"move": m}, 200)
	}
	check := func(parent, expected string) {
		t.Helper()
		var titles string
		for _, p := range parsePageResult[[]pageMeta](t, c.call(t, "GET", "pages", nil, 200)) {
			if p.DeletedAt != nil || (p.ParentID == nil && parent != "") || (p.ParentID != nil && *p.ParentID != parent) {
				continue
			}
			titles += p.Title
			if p.Version != 1 || p.Position != int64(len(titles)) {
				t.Fatalf("unexpected page metadata: %+v", p)
			}
		}
		if titles != expected {
			t.Fatalf("got %q, want %q", titles, expected)
		}
	}

	move(a, "up", "")
	move(d, "down", "")
	check("", "ABD")
	move(a, "after", strings.ToUpper(d))
	check("", "BDA")
	move(a, "before", b)
	check("", "ABD")
	c.call(t, "PATCH", "pages/"+x, M{"parentId": strings.ToUpper(b)}, 200)
	check(b, "XY")
	move(d, "inside", b)
	check(b, "XYD")
	move(x, "after", a)
	check("", "AXB")
	check(x, "Z")
	// A second client moves the anchor. Follow its current parent and slot.
	c.call(t, "PATCH", "pages/"+y, M{"parentId": x}, 200)
	move(d, "before", y)
	check(x, "ZDY")
	move(d, "down", "")
	check(x, "ZYD")
	move(child, "inside", x)
	check(x, "YDZ")
	c.call(t, "PATCH", "pages/"+d, M{"parentId": nil, "position": 1, "title": "C"}, 200)
	check("", "ACXB")
	// Legacy databases can have tied positions. Both display and moves use ID as the tie breaker.
	if _, err := app.db.Exec(t.Context(), "UPDATE pages SET position=9 WHERE parent_id=$1", x); err != nil {
		t.Fatal(err)
	}
	move(min(child, y), "down", "")
	if child < y {
		check(x, "YZ")
	} else {
		check(x, "ZY")
	}
}

func TestPageMoveRejectsInvalidInput(t *testing.T) {
	app := testApp(t)
	c, other := newPagesClient(t, app), newPagesClient(t, app)
	root := c.create(t, "目录", nil)
	child := c.create(t, "子页", root)
	deep := c.create(t, "孙页", child)
	foreign := other.create(t, "其他账号", nil)
	deleted := c.create(t, "回收站", nil)
	c.call(t, "DELETE", "pages/"+deleted, nil, 200)
	list := func() string { return string(c.call(t, "GET", "pages", nil, 200)) }
	before := list()
	up := M{"kind": "up"}
	for _, body := range []M{
		{"move": nil}, {"move": "up"}, {"move": M{}}, {"move": M{"kind": "left"}},
		{"move": up, "parentId": nil}, {"move": up, "position": 0},
		{"move": M{"kind": "down", "targetId": child}}, {"move": M{"kind": "before"}},
		{"move": M{"kind": "inside", "targetId": "bad"}},
		{"move": M{"kind": "up", "position": 1}},
		{"position": nil}, {"position": -1}, {"position": 1 << 53},
	} {
		c.call(t, "PATCH", "pages/"+root, body, 400)
	}
	for _, kind := range []string{"before", "after", "inside"} {
		for target, status := range map[string]int{
			strings.ToUpper(root): 400, child: 400, deep: 400,
			foreign: 404, deleted: 404, uuid.NewString(): 404,
		} {
			c.call(t, "PATCH", "pages/"+root, M{"move": M{"kind": kind, "targetId": target}}, status)
		}
	}
	for _, source := range []string{deleted, foreign} {
		c.call(t, "PATCH", "pages/"+source, M{"move": up}, 404)
	}
	if list() != before {
		t.Fatal("invalid move changed the page tree")
	}
}

func TestPageMoveAtBoundaryKeepsTrashSlots(t *testing.T) {
	c := newPagesClient(t, testApp(t))
	ids := make(map[rune]string)
	for _, title := range "ABCDE" {
		ids[title] = c.create(t, string(title), nil)
	}
	for _, title := range "BCE" {
		c.call(t, "DELETE", "pages/"+ids[title], nil, 200)
	}
	// Another tab removed E after the menu opened, so D is already last.
	c.call(t, "PATCH", "pages/"+ids['D'], M{"move": M{"kind": "down"}}, 200)
	for _, title := range "CBE" {
		c.call(t, "POST", "pages/"+ids[title]+"/restore", nil, 200)
	}
	var order string
	for _, p := range parsePageResult[[]pageMeta](t, c.call(t, "GET", "pages", nil, 200)) {
		order += p.Title
	}
	if order != "ABCDE" {
		t.Fatalf("boundary move changed restored order: %s", order)
	}
}
