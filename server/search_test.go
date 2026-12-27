package server

import (
	"cmp"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type searchPlanNode struct {
	Rows     float64          `json:"Actual Rows"`
	Loops    float64          `json:"Actual Loops"`
	Start    float64          `json:"Actual Startup Time"`
	Total    float64          `json:"Actual Total Time"`
	Output   []string         `json:"Output"`
	Type     string           `json:"Node Type"`
	Subplan  string           `json:"Subplan Name"`
	Parent   string           `json:"Parent Relationship"`
	Index    string           `json:"Index Name"`
	Table    string           `json:"Relation Name"`
	Hit      int              `json:"Shared Hit Blocks"`
	Read     int              `json:"Shared Read Blocks"`
	Children []searchPlanNode `json:"Plans"`
}

func TestSearchSubtree(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	paragraph := M{"type": "paragraph", "content": []M{{"type": "text", "text": "abc"}}}
	noisy := make([]M, 101)
	for i := range noisy {
		noisy[i] = paragraph
	}
	c.call(t, "POST", "pages", M{"title": "A", "doc": M{"type": "doc", "content": noisy}}, 201)
	root := c.create(t, "abc", nil)
	child := c.create(t, "abc", root)
	leaf := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{
		"title": "Z", "parentId": child, "doc": M{"type": "doc", "content": []M{paragraph}},
	}, 201))
	const search = "search?q=abc"
	all := parsePageResult[[]searchHit](t, c.call(t, "GET", search, nil, 200))
	if len(all) != 100 || slices.ContainsFunc(all, func(h searchHit) bool { return h.PageID == leaf.ID }) {
		t.Fatal("expected grandchild to fall outside the workspace cap")
	}
	path := search + "&root=" + root
	for _, scope := range []string{"&scope=body&rootId=", "&kind=body&root="} {
		hits := parsePageResult[[]searchHit](t, c.call(t, "GET", search+scope+root, nil, 200))
		if len(hits) != 1 || hits[0].PageID != leaf.ID || hits[0].BlockID == nil {
			t.Fatal("expected only the scoped body match", hits)
		}
	}
	c.call(t, "GET", path+"&rootId="+child, nil, 400)
	c.call(t, "GET", path+"&scope=invalid", nil, 400)
	c.call(t, "GET", path+"&scope=body&kind=titles", nil, 400)
	hits := parsePageResult[[]searchHit](t, c.call(t, "GET", path, nil, 200))
	if len(hits) != 3 || hits[2].PageID != leaf.ID || hits[2].BlockID == nil {
		t.Fatal("expected root, child and grandchild body", hits)
	}
	other.create(t, "abc", nil)
	if got := parsePageResult[[]searchHit](t, other.call(t, "GET", path, nil, 200)); len(got) != 0 {
		t.Fatal("another owner's page cannot be the search root", got)
	}
	c.call(t, "GET", search+"&root=invalid", nil, 400)
	c.call(t, "DELETE", "pages/"+child, nil, 200)
	if got := parsePageResult[[]searchHit](t, c.call(t, "GET", path, nil, 200)); len(got) != 1 || got[0].PageID != root {
		t.Fatal("trash in results", got)
	}
}

// EXPLAIN VERBOSE repeats child expressions at parent nodes. Count the
// rows at the lowest projection, never logging the expressions themselves.
func (p searchPlanNode) snippetRows() float64 {
	var count float64
	for _, child := range p.Children {
		count += child.snippetRows()
	}
	if count != 0 {
		return count
	}
	for _, expression := range p.Output {
		if strings.Contains(strings.ToLower(expression), "substring(") {
			return p.Rows * p.Loops
		}
	}
	return 0
}

func (p searchPlanNode) steps() []string {
	if p.Loops == 0 {
		return nil // A planned scan need not have executed.
	}
	name := p.Index
	if name == "" {
		name = p.Table
	}
	rows := []string{strings.TrimSpace(p.Type + " " + name)}
	for _, child := range p.Children {
		rows = append(rows, child.steps()...)
	}
	return rows
}

// PostgreSQL reports inclusive times per loop. Only subtract adjacent
// nodes within the same loop; a Gather Merge can have multiple sort workers.
func (p searchPlanNode) sortStages(name string) string {
	if p.Loops == 0 {
		return name + "=skipped"
	}
	for p.Type != "Sort" && len(p.Children) == 1 {
		p = p.Children[0]
	}
	if p.Type != "Sort" || len(p.Children) != 1 || p.Children[0].Loops != p.Loops {
		return name + "=unavailable"
	}
	filter := p.Children[0].Total
	return fmt.Sprintf("%s_filter=%.3fms %s_sort=%.3fms %s_loops=%.0f", name, filter, name, p.Total-filter, name, p.Loops)
}

func (p searchPlanNode) stages() string {
	var initial, global, selected searchPlanNode
	for _, child := range p.Children {
		switch child.Subplan {
		case "CTE initial":
			initial = child
		case "CTE global_hits":
			global = child
		default:
			if child.Parent == "Subquery" {
				selected = child
			}
		}
	}
	if initial.Type != "Limit" || global.Type != "Limit" || selected.Type != "Limit" || selected.Loops != 1 || p.snippetRows() > p.Rows {
		return "stages=unavailable"
	}
	return fmt.Sprintf("%s %s excerpt=%.3fms", initial.sortStages("initial"), global.sortStages("global"), p.Total-selected.Total)
}

// Measure the live PostgreSQL plan without imposing timing thresholds on CI.
func TestSearchPlan(t *testing.T) {
	if os.Getenv("RUN_SEARCH_PLAN") != "1" {
		t.Skip("set RUN_SEARCH_PLAN=1 for the 30,000- and 300,000-block measurements")
	}
	for _, pages := range []int{150, 1500} {
		t.Run(fmt.Sprint(pages*200), func(t *testing.T) { measureSearchPlan(t, pages) })
	}
}

func measureSearchPlan(t *testing.T, pages int) {
	a := testApp(t)
	ctx := t.Context()
	owner := uuid.NewString()
	err := a.write(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO users(id,username,password_hash) VALUES($1,'检索测试','test')", owner); err != nil {
			return err
		}
		for i := range pages {
			content := make([]editorNode, 200)
			for j := range content {
				marker := "风管组件"
				if i%10 == 0 && j == 30 {
					marker = "电控盒安装"
				}
				line := fmt.Sprintf("第%d册第%d项。核对物料清单，记录本次工程的装配结果与照片编号。%s。", i, j, marker)
				content[j] = editorNode{Type: "paragraph", Attrs: M{"id": uuid.NewString()}, Content: []editorNode{{Type: "text", Text: line}}}
			}
			data, err := json.Marshal(editorNode{Type: "doc", Content: content})
			if err != nil {
				return err
			}
			doc, err := inspectDocument(data, false)
			if err != nil {
				return err
			}
			id := uuid.NewString()
			_, err = tx.Exec(ctx, "INSERT INTO pages(id,title,owner_id,position) VALUES($1,$2,$3,$4)", id, fmt.Sprintf("参考册%d", i), owner, i)
			if err != nil {
				return err
			}
			if err := insertVersion(ctx, tx, owner, id, 1, doc, versionRequest{}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = a.db.Exec(ctx, "VACUUM ANALYZE pages,blocks"); err != nil {
		t.Fatal(err)
	}
	tx, err := a.db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	var version, locale string
	if err := tx.QueryRow(ctx, "SELECT current_setting('server_version'),datctype FROM pg_database WHERE datname=current_database()").Scan(&version, &locale); err != nil {
		t.Fatal(err)
	}
	t.Logf("PostgreSQL %s locale=%s documents=%d blocks=%d", version, locale, pages, pages*200)
	measure := func(profile, term string, matches int) {
		t.Helper()
		sql, pattern := searchQuery(term, false, false, "")
		type sample struct {
			Execution float64        `json:"Execution Time"`
			Plan      searchPlanNode `json:"Plan"`
		}
		var samples []sample
		for i := range 8 {
			var report []sample
			err := tx.QueryRow(ctx, "EXPLAIN (ANALYZE, VERBOSE, BUFFERS, FORMAT JSON) "+sql, owner, pattern, term).Scan(&report)
			if err != nil {
				t.Fatal(err)
			}
			if i != 0 {
				samples = append(samples, report[0])
			}
		}
		rows, err := tx.Query(ctx, sql, owner, pattern, term)
		if err != nil {
			t.Fatal(err)
		}
		hits, err := pgx.CollectRows(rows, pgx.RowToStructByPos[searchHit])
		if err != nil {
			t.Fatal(err)
		}
		if len(hits) != min(100, matches) {
			t.Fatalf("%s: %d hits", profile, len(hits))
		}
		for i, hit := range hits {
			if hit.BlockID == nil || !strings.Contains(hit.Text, term) {
				t.Fatalf("%s: missing block or excerpt at %d", profile, i)
			}
		}
		slices.SortFunc(samples, func(a, b sample) int { return cmp.Compare(a.Execution, b.Execution) })
		median := samples[len(samples)/2]
		plan := median.Plan
		t.Logf("%s matches=%d hits=%d n=%d median=%.3fms max=%.3fms startup=%.3fms %s snippets=%.0f buffers_hit=%d buffers_read=%d plan=%v",
			profile, matches, len(hits), len(samples), median.Execution, samples[len(samples)-1].Execution, plan.Start, plan.stages(), plan.snippetRows(), plan.Hit, plan.Read, plan.steps())
		for _, s := range samples {
			if n := s.Plan.snippetRows(); n != float64(len(hits)) {
				t.Errorf("%s: projected snippets for %.0f rows, expected %d", profile, n, len(hits))
				break
			}
		}
	}
	rare := pages / 10
	for i, term := range []string{"盒", "电控", "电控盒"} {
		measure(fmt.Sprintf("%d-low", i+1), term, rare)
	}
	measure("1-high", "录", pages*200)
	measure("2-high", "记录", pages*200)
	measure("3-high", "风管组", pages*200-rare)
	for i, term := range []string{"锚", "锚链", "锚链环"} {
		measure(fmt.Sprintf("%d-zero", i+1), term, 0)
	}
	if pages != 150 {
		return
	}
	// All DDL here is rolled back, exclusively in a new database created by testApp.
	if _, err = tx.Exec(ctx, "DROP INDEX blocks_search,pages_search"); err != nil {
		t.Fatal(err)
	}
	measure("without-trgm", "电控盒", rare)
}

func TestSearchSourceOrderAndExcerpts(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	const term = "电控盒"
	longText := strings.Repeat("甲", 45) + term + strings.Repeat("乙", 130)
	excerpt := strings.Repeat("甲", 24) + term + strings.Repeat("乙", 98)
	var asset string
	if err := a.db.QueryRow(t.Context(), `INSERT INTO assets(owner_id,name,mime,size,sha256,ocr_text)
        SELECT user_id,'sample','image/png',12,repeat('a',64),$2 FROM auth_sessions WHERE token_hash=$1 RETURNING id`,
		sessionDigest(c.cookie.Value), longText).Scan(&asset); err != nil {
		t.Fatal(err)
	}
	first, second, image := uuid.NewString(), uuid.NewString(), uuid.NewString()
	paragraph := func(id, text string) M {
		return M{"type": "paragraph", "attrs": M{"id": id}, "content": []M{{"type": "text", "text": text}}}
	}
	doc := M{"type": "doc", "content": []M{
		M{"type": "image", "attrs": M{"id": image, "src": "/api/assets/" + asset}},
		paragraph(first, longText), paragraph(second, term),
	}}
	title := "B" + longText
	id := parsePageResult[pageMeta](t, c.call(t, "POST", "pages", M{"title": title, "doc": doc}, 201)).ID
	// Same title and timestamp must still produce a stable page order.
	names := []string{c.create(t, "A"+term, nil), c.create(t, "A"+term, nil)}
	slices.Sort(names)
	deleted := c.create(t, term, nil)
	c.call(t, "DELETE", "pages/"+deleted, nil, 200)
	other.call(t, "POST", "pages", M{"title": term, "doc": M{"type": "doc", "content": []M{paragraph(uuid.NewString(), term)}}}, 201)
	if _, err := a.db.Exec(t.Context(), `UPDATE pages SET created_at='2020-02-29T00:00:00Z',
        updated_at=CASE WHEN id=$1 THEN TIMESTAMPTZ '2020-02-29T23:59:59Z' ELSE TIMESTAMPTZ '2020-02-29T00:00:00Z' END`, id); err != nil {
		t.Fatal(err)
	}
	a1 := searchHit{names[0], nil, "A" + term, "A" + term}
	a2 := searchHit{names[1], nil, "A" + term, "A" + term}
	b := searchHit{id, nil, title, title}
	blocks := []searchHit{{id, &first, title, excerpt}, {id, &second, title, term}}
	ocr := searchHit{id, &image, title, "图片文字 · " + excerpt}
	const dates = "&from=2020-02-29T00:00:00Z&until=2020-03-01T00:00:00Z"
	check := func(suffix string, want ...searchHit) {
		t.Helper()
		w := c.request("GET", "search?q="+url.QueryEscape(term)+suffix, nil)
		if w.Code != 200 {
			t.Fatalf("search returned %d", w.Code)
		}
		hits := parsePageResult[[]searchHit](t, w.Body.Bytes())
		if !reflect.DeepEqual(hits, want) {
			t.Fatalf("incorrect order, location or excerpt (%d hits, want %d)", len(hits), len(want))
		}
	}
	check("", a1, a2, b, blocks[0], blocks[1], ocr)
	check(dates+"&dateField=created", a1, a2, b, blocks[0], blocks[1], ocr)
	check(dates+"&dateField=updated", b, a1, a2, blocks[0], blocks[1], ocr)
	check("&kind=blocks", blocks...)
	check("&kind=titles", a1, a2, b)
	check("&root="+id+dates, b, blocks[0], blocks[1], ocr)
}

func TestSearchByCreation(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	root := c.create(t, "data", nil)
	child := c.create(t, "data", root)
	missing := c.create(t, "data", root)
	if _, err := a.db.Exec(t.Context(), `UPDATE pages SET created_at=CASE WHEN id=$1 THEN TIMESTAMPTZ '2020-02-29 00:00:00+00' END WHERE id IN ($1,$2)`, child, missing); err != nil {
		t.Fatal(err)
	}
	const base = "search?q=data&from=2020-02-29T00:00:00Z&until=2020-03-01T00:00:00Z"
	for _, suffix := range []string{"", "&root=" + root} {
		if got := parsePageResult[[]searchHit](t, c.call(t, "GET", base+suffix, nil, 200)); len(got) != 0 {
			t.Fatal(got)
		}
		if got := parsePageResult[[]searchHit](t, c.call(t, "GET", base+suffix+"&dateField=created", nil, 200)); len(got) != 1 || got[0].PageID != child {
			t.Fatal(got)
		}
	}
	c.call(t, "GET", base+"&dateField=other", nil, 400)
	c.call(t, "GET", "pages", nil, 200)
}

func TestSearchLocalDateBoundary(t *testing.T) {
	a := testApp(t)
	// Seed independent UTC instants. The client sends consecutive local
	// midnights, which span 23 or 25 hours on the New York transition days.
	for _, tc := range []struct{ zone, day, startUTC, endUTC string }{
		{"Asia/Shanghai", "2020-02-29", "2020-02-28T16:00:00Z", "2020-02-29T16:00:00Z"},
		{"America/New_York", "2024-03-10", "2024-03-10T05:00:00Z", "2024-03-11T04:00:00Z"},
		{"America/New_York", "2024-11-03", "2024-11-03T04:00:00Z", "2024-11-04T05:00:00Z"},
	} {
		t.Run(tc.zone+"/"+tc.day, func(t *testing.T) {
			loc, err := time.LoadLocation(tc.zone)
			if err != nil {
				t.Fatal(err)
			}
			from, err := time.ParseInLocation(time.DateOnly, tc.day, loc)
			if err != nil {
				t.Fatal(err)
			}
			q := url.Values{
				"dateField": {"created"},
				"from":      {from.Format(time.RFC3339)},
				"until":     {from.AddDate(0, 0, 1).Format(time.RFC3339)},
			}

			c := newPagesClient(t, a)
			page := func(parent, created any, updated time.Time) string {
				t.Helper()
				id := c.create(t, "data", parent)
				if _, err := a.db.Exec(t.Context(), "UPDATE pages SET created_at=$1,updated_at=$2 WHERE id=$3", created, updated, id); err != nil {
					t.Fatal(err)
				}
				return id
			}
			start, err := time.Parse(time.RFC3339, tc.startUTC)
			if err != nil {
				t.Fatal(err)
			}
			end, err := time.Parse(time.RFC3339, tc.endUTC)
			if err != nil {
				t.Fatal(err)
			}
			root := page(nil, start, start)
			before, last := start.Add(-time.Microsecond), end.Add(-time.Microsecond)
			updated := page(root, before, last)
			created := page(root, last, before)
			page(root, end, end)
			page(root, nil, end)
			outside := page(nil, start.Add(time.Hour), start.Add(time.Hour))

			check := func(want ...string) {
				t.Helper()
				hits := parsePageResult[[]searchHit](t, c.call(t, "GET", "search?"+q.Encode(), nil, 200))
				var got []string
				for _, h := range hits {
					got = append(got, h.PageID)
				}
				if !slices.Equal(got, want) {
					t.Fatalf("unexpected %s boundary or order (scoped=%t, hits=%d)", q.Get("dateField"), q.Has("root"), len(hits))
				}
			}
			check(created, outside, root)
			q.Set("dateField", "updated")
			check(updated, outside, root)
			q.Set("root", root)
			check(updated, root)
			q.Set("dateField", "created")
			check(created, root)
		})
	}
}
