package server

import (
	"cmp"
	"fmt"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// Count rows returned by scans of the block table, excluding index probes.
// A full match set should never have to reach the global sort for dense terms.
func (p searchPlanNode) blockRows() float64 {
	if p.Table == "blocks" {
		return p.Rows * p.Loops
	}
	var n float64
	for _, child := range p.Children {
		n += child.blockRows()
	}
	return n
}

func explainSearch(t *testing.T, a *App, c pagesClient, term string) searchPlanNode {
	t.Helper()
	ctx := t.Context()
	var owner string
	if err := a.db.QueryRow(ctx, "SELECT user_id FROM auth_sessions WHERE token_hash=$1", sessionDigest(c.cookie.Value)).Scan(&owner); err != nil {
		t.Fatal(err)
	}

	sql, pattern := searchQuery(term, false, false, "")
	var report []struct{ Plan searchPlanNode }
	if err := a.db.QueryRow(ctx, "EXPLAIN (ANALYZE, VERBOSE, FORMAT JSON) "+sql, owner, pattern, term).Scan(&report); err != nil {
		t.Fatal(err)
	}
	return report[0].Plan
}

func (p searchPlanNode) cte(t *testing.T, name string) searchPlanNode {
	t.Helper()
	for _, child := range p.Children {
		if child.Subplan == "CTE "+name {
			return child
		}
	}
	t.Fatalf("missing %s in the executed plan", name)
	return searchPlanNode{}
}

func TestSearchOrderedLimit(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)

	// Use the API to index tied page titles, with enough matches for the
	// cutoff to land mid-page. A title on the last page outranks all blocks.
	const pages, blocks = 16, 40
	var titles, bodies []searchHit
	for page := pages - 1; page >= 0; page-- {
		title := fmt.Sprintf("%02d", page/2)
		if page == pages-1 {
			title += "风管组件电控盒"
		}
		content := make([]M, blocks)
		var hits []searchHit
		for i := range content {
			id := uuid.NewString()
			text := fmt.Sprintf("风管组件%d", i)
			if i < 7 {
				text += "电控盒"
			}
			if i == 0 {
				text += "甲A%_\\"
			}
			content[i] = M{"type": "paragraph", "attrs": M{"id": id}, "content": []M{{"type": "text", "text": text}}}
			hits = append(hits, searchHit{"", &id, title, text})
		}
		id := parsePageResult[pageMeta](t, c.call(t, "POST", "pages", M{"title": title, "doc": M{"type": "doc", "content": content}}, 201)).ID
		titles = append(titles, searchHit{id, nil, title, title})
		for i := range hits {
			hits[i].PageID = id
		}
		bodies = append(bodies, hits...)
	}
	// Reference order for an unrestricted query. Stable sort preserves
	// document ordinals, independent of insertion order and the SQL plan.
	for _, source := range [][]searchHit{titles, bodies} {
		slices.SortStableFunc(source, func(a, b searchHit) int {
			return cmp.Or(cmp.Compare(a.Title, b.Title), cmp.Compare(a.PageID, b.PageID))
		})
	}

	for _, term := range []string{"风", "风管", "风管组", "盒", "电控", "电控盒", "甲a", "a%_\\", "不存在"} {
		var want []searchHit
		for _, hit := range append(titles, bodies...) {
			if strings.Contains(strings.ToLower(hit.Text), term) {
				want = append(want, hit)
			}
		}
		dense := len(want) > pages*blocks
		want = want[:min(100, len(want))]
		got := parsePageResult[[]searchHit](t, c.call(t, "GET", "search?q="+url.QueryEscape(term), nil, 200))
		if !slices.EqualFunc(got, want, func(a, b searchHit) bool { return reflect.DeepEqual(a, b) }) {
			t.Fatalf("wrong order, locations or excerpts: got %d hits, want %d", len(got), len(want))
		}
		if dense {
			plan := explainSearch(t, a, c, term)
			if n := plan.snippetRows(); n != 100 {
				t.Errorf("dense search projected %.0f excerpts, want 100", n)
			}
			if n := plan.cte(t, "global_hits").Loops; n != 0 {
				t.Errorf("dense search executed global query %.0f times", n)
			}
			if stages := plan.stages(); strings.Contains(stages, "unavailable") || !strings.Contains(stages, "excerpt=") {
				t.Errorf("could not measure sorting and excerpts for the dense query: %s", stages)
			}
			if n := plan.blockRows(); n >= pages*blocks {
				t.Errorf("dense term returned %.0f block rows from scans despite filling the limit within three pages", n)
			}
		}
	}
}

func TestSearchPrefixBudget(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)

	// Sparse hits on either side of the cutoff outrank a full page of
	// later hits. Never combine an incomplete first page with later pages.
	var want []string
	for page, size := range []int{2400, 140} {
		content := make([]M, size)
		for i := range content {
			id := uuid.NewString()
			text := "空白"
			if page == 1 || i == 0 || i == 512 || i == size-1 {
				text = "电控盒"
				want = append(want, id)
			}
			content[i] = M{"type": "paragraph", "attrs": M{"id": id}, "content": []M{{"type": "text", "text": text}}}
		}
		c.call(t, "POST", "pages", M{"title": fmt.Sprint(page), "doc": M{"type": "doc", "content": content}}, 201)
	}
	if _, err := a.db.Exec(t.Context(), "ANALYZE blocks"); err != nil {
		t.Fatal(err)
	}
	got := parsePageResult[[]searchHit](t, c.call(t, "GET", "search?q=电控盒", nil, 200))
	if len(got) != 100 {
		t.Fatalf("got %d results, want 100", len(got))
	}
	for i, hit := range got {
		if hit.BlockID == nil || *hit.BlockID != want[i] {
			t.Fatalf("wrong block at position %d after truncating the first page", i)
		}
	}
	for _, term := range []string{"电控盒", "不存在"} {
		plan := explainSearch(t, a, c, term)
		if n := plan.cte(t, "global_hits").Loops; n != 1 {
			t.Errorf("incomplete prefix required a global query, got %.0f loops", n)
		}
		probe := plan.cte(t, "probe")
		if probe.Rows != 512 || probe.Loops != 1 {
			t.Errorf("expected one 512-block prefix, got %.0f rows over %.0f loops", probe.Rows, probe.Loops)
		}
		if n := probe.blockRows(); n > 4*512 {
			t.Errorf("probe retrieved %.0f rows before matching", n)
		}
	}
}
