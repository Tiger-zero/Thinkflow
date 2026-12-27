package server

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestSearchFilters(t *testing.T) {
	app := testApp(t)
	c, other := newPagesClient(t, app), newPagesClient(t, app)
	create := func(title string, parent any, lines ...string) string {
		t.Helper()
		content := make([]editorNode, len(lines))
		for i, line := range lines {
			content[i] = editorNode{Type: "paragraph", Content: []editorNode{{Type: "text", Text: line}}}
		}
		body := M{"title": title, "parentId": parent, "doc": editorNode{Type: "doc", Content: content}}
		return parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", body, 201)).ID
	}
	root := create("B 电控盒", nil, "电控盒接线")
	child := c.create(t, "C 电控盒", root)
	leaf := create("D 说明", child, "电控盒_%", "编号")
	trash := create("E 电控盒", root, "电控盒故障")
	c.call(t, "DELETE", "pages/"+trash, nil, 200)
	foreign := other.create(t, "F 电控盒", nil)
	// All 100 global hits for 编号 precede the only hit under root.
	outside := create("A 电控盒", nil, slices.Repeat([]string{"编号"}, 100)...)

	search := func(t *testing.T, query, filters string) []searchHit {
		t.Helper()
		return parsePageResult[[]searchHit](t, c.call(t, "GET", "search?q="+url.QueryEscape(query)+filters, nil, 200))
	}
	inTree := "&rootId=" + root
	for _, tc := range []struct {
		name, query, filters string
		want                 []string
	}{
		{"default", "电控盒", "", []string{outside, root, child, root + "#", leaf + "#"}},
		{"all", "电控盒", "&scope=all", []string{outside, root, child, root + "#", leaf + "#"}},
		{"title", "电控盒", "&scope=title", []string{outside, root, child}},
		{"body", "电控盒", "&scope=body", []string{root + "#", leaf + "#"}},
		{"root-included", "电控盒", inTree, []string{root, child, root + "#", leaf + "#"}},
		{"tree-title", "盒", inTree + "&scope=title", []string{root, child}},
		{"tree-body", "编号", inTree + "&scope=body", []string{leaf + "#"}},
		{"tree-all-before-limit", "编号", inTree + "&scope=all", []string{leaf + "#"}},
		{"literal", "盒_%", "&rootId=" + child + "&scope=body", []string{leaf + "#"}},
		{"trash", "电控盒", "&rootId=" + trash, nil},
		{"foreign", "电控盒", "&rootId=" + foreign, nil},
		{"missing", "电控盒", "&rootId=" + uuid.NewString(), nil},
		{"empty", " ", inTree + "&scope=title", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hits := search(t, tc.query, tc.filters)
			if len(hits) != len(tc.want) {
				t.Fatalf("got %d hits, want %d", len(hits), len(tc.want))
			}
			for i, hit := range hits {
				id := hit.PageID
				if hit.BlockID != nil {
					id += "#"
				}
				if id != tc.want[i] {
					t.Errorf("hit %d = %+v, want %s", i, hit, tc.want[i])
				}
			}
		})
	}
	if hits := search(t, "编号", ""); len(hits) != 100 || slices.ContainsFunc(hits, func(h searchHit) bool { return h.PageID != outside }) {
		t.Fatal("expected the global limit to exclude the later subtree hit")
	}
	c.call(t, "GET", "search?q=x&scope=unknown", nil, 400)
	c.call(t, "GET", "search?q=x&rootId=bad", nil, 400)
}

type searchPlanNode struct {
	Type     string           `json:"Node Type"`
	Index    string           `json:"Index Name"`
	Table    string           `json:"Relation Name"`
	Hit      int              `json:"Shared Hit Blocks"`
	Read     int              `json:"Shared Read Blocks"`
	Children []searchPlanNode `json:"Plans"`
}

func (p searchPlanNode) steps() []string {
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

// Run explicitly: the 30,000-block fixture is intended to measure the live
// PostgreSQL plan, not to impose timing thresholds on a shared CI runner.
func TestSearchPlan(t *testing.T) {
	if os.Getenv("RUN_SEARCH_PLAN") != "1" {
		t.Skip("set RUN_SEARCH_PLAN=1 for the 30,000-block measurement")
	}
	a := testApp(t)
	ctx := t.Context()
	owner := uuid.NewString()
	err := a.write(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO users(id,username,password_hash) VALUES($1,'检索测试','test')", owner); err != nil {
			return err
		}
		for i := range 150 {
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
			if err := insertVersion(ctx, tx, owner, id, 1, doc, nil, nil); err != nil {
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
	t.Logf("PostgreSQL %s locale=%s documents=150 blocks=30000", version, locale)
	measure := func(profile, term string) {
		t.Helper()
		sql, args := searchQuery(owner, term, "", "")
		var report []struct {
			Execution float64        `json:"Execution Time"`
			Plan      searchPlanNode `json:"Plan"`
		}
		var samples []float64
		for i := range 8 {
			err := tx.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql, args).Scan(&report)
			if err != nil {
				t.Fatal(err)
			}
			if i != 0 {
				samples = append(samples, report[0].Execution)
			}
		}
		rows, err := tx.Query(ctx, sql, args)
		if err != nil {
			t.Fatal(err)
		}
		hits, err := pgx.CollectRows(rows, pgx.RowToStructByPos[searchHit])
		if err != nil {
			t.Fatal(err)
		}
		if len(hits) != 15 {
			t.Fatalf("%s %q: %d hits", profile, term, len(hits))
		}
		slices.Sort(samples)
		plan := report[0].Plan
		t.Logf("%s %s hits=%d median=%.3fms p95=%.3fms shared buffers hit=%d read=%d plan=%v",
			profile, term, len(hits), samples[3], samples[6], plan.Hit, plan.Read, plan.steps())
	}
	for _, term := range []string{"盒", "电控", "电控盒"} {
		measure("with-trgm", term)
	}
	// All DDL here is rolled back, exclusively in a new database created by testApp.
	if _, err = tx.Exec(ctx, "DROP INDEX blocks_search,pages_search"); err != nil {
		t.Fatal(err)
	}
	measure("without-trgm", "电控盒")
}
