package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

type outlineItem struct {
	ID    string `json:"id"`
	Level int    `json:"level"`
	Text  string `json:"text"`
}

func pageOutline(doc json.RawMessage) ([]outlineItem, error) {
	// Ignore nested headings and avoid materializing every attribute and
	// mark in long documents when only a top-level outline is requested.
	var root struct {
		Content []struct {
			Type  string
			Attrs struct {
				ID    string
				Level any
			}
			Content []struct {
				Type string
				Text string
			}
		}
	}
	if err := json.Unmarshal(doc, &root); err != nil {
		return nil, err
	}
	items := []outlineItem{}
	for _, n := range root.Content {
		if n.Type != "heading" {
			continue
		}
		var text strings.Builder
		for _, in := range n.Content {
			if in.Type == "hardBreak" {
				text.WriteByte('\n')
			} else {
				text.WriteString(in.Text)
			}
		}
		level, _ := n.Attrs.Level.(float64)
		items = append(items, outlineItem{ID: n.Attrs.ID, Level: int(level), Text: text.String()})
	}
	return items, nil
}

type searchHit struct {
	PageID  string  `json:"pageId"`
	BlockID *string `json:"blockId"`
	Title   string  `json:"title"`
	Text    string  `json:"text"`
}

func searchQuery(term string, scoped, dated bool, kind string) (string, string) {
	// The GIN trigram index cannot narrow one- and two-character searches.
	// Use literal matching there, and escape SQL wildcard characters for LIKE.
	trigram := utf8.RuneCountInString(term) >= 3
	pattern := term
	if trigram {
		pattern = "%" + strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(term) + "%"
	}
	// No case mapping can produce or change a Han character. Avoid folding
	// every row for literal searches while preserving mixed-script matching.
	han := strings.IndexFunc(term, func(r rune) bool { return !unicode.Is(unicode.Han, r) }) == -1
	literal := func(column, value string) string {
		if han {
			return "strpos(" + column + "," + value + ")>0"
		}
		return "strpos(lower(" + column + "),lower(" + value + "))>0"
	}
	predicate := func(column string) string {
		if trigram {
			return "lower(" + column + ") LIKE lower($2::text)"
		}
		return literal(column, "$2::text")
	}
	// Apply the same visibility and date filters before choosing any pages.
	// Inline this relation so sparse queries can still start at a GIN index.
	prefix, filter := "WITH ", ""
	if scoped {
		prefix = `WITH RECURSIVE scope(id) AS (
            SELECT id FROM pages WHERE owner_id=$1 AND id=$4 AND deleted_at IS NULL
            UNION
            SELECT p.id FROM pages p JOIN scope s ON p.parent_id=s.id
            WHERE p.owner_id=$1 AND p.deleted_at IS NULL
        ), `
		filter = " AND p.id IN (SELECT id FROM scope)"
	}
	pageOrder := "title,id"
	if dated {
		pageOrder = "updated_at DESC,title,id"
		if scoped {
			filter += " AND p.updated_at >= $5 AND p.updated_at < $6"
		} else {
			filter += " AND p.updated_at >= $4 AND p.updated_at < $5"
		}
	}
	order := "priority," + pageOrder + ",ordinal"
	prefix += `visible AS NOT MATERIALIZED (
        SELECT p.id,p.title,p.updated_at FROM pages p
        WHERE p.owner_id=$1 AND p.deleted_at IS NULL` + filter + `
    )`
	hits := `SELECT p.id,NULL::uuid AS block_id,p.title,p.title AS body,0 AS priority,0 AS ordinal,p.updated_at
        FROM visible p WHERE ` + predicate("p.title")
	if kind != "titles" {
		blockFilter := ""
		if kind == "blocks" || kind == "body" {
			hits += " AND false"
		}
		if kind == "blocks" {
			blockFilter = " AND b.type IN ('paragraph','heading','codeBlock')"
		}

		// Limit before matching. Merging at most four 512-block pages
		// and taking the first 512 in result order gives a true prefix:
		// no later page can displace the unseen tail of an earlier one.
		prefix += `, probe AS MATERIALIZED (
        SELECT p.id,b.id AS block_id,p.title,b.body,b.type,b.ordinal,p.updated_at
        FROM (SELECT * FROM visible ORDER BY ` + pageOrder + ` LIMIT 4) p
        CROSS JOIN LATERAL (
            SELECT id,body,type,ordinal FROM blocks WHERE page_id=p.id
            ORDER BY ordinal LIMIT 512
        ) b
        ORDER BY ` + pageOrder + `,ordinal LIMIT 512
    ), initial AS MATERIALIZED (
        ` + hits + `
        UNION ALL
        SELECT id,block_id,title,body,1,ordinal,updated_at
        FROM probe b WHERE ` + literal("b.body", "$3::text") + blockFilter + `
        ORDER BY ` + order + ` LIMIT 100
    )`
		// A full prefix outranks all remaining blocks and OCR. Otherwise
		// retain only its title hits and take blocks from the global query,
		// including hits beyond the cutoff on a partially probed page.
		rest := `SELECT p.id,b.id AS block_id,p.title,b.body,1 AS priority,b.ordinal,p.updated_at
        FROM blocks b JOIN visible p ON b.page_id=p.id
        WHERE ` + predicate("b.body") + blockFilter
		if kind == "" || kind == "body" {
			rest += `
        UNION ALL
        SELECT p.id,b.id,p.title,a.ocr_text,2,b.ordinal,p.updated_at
        FROM assets a JOIN blocks b ON a.id=b.image_asset JOIN visible p ON p.id=b.page_id
        WHERE a.owner_id=$1 AND a.ocr_text<>'' AND ` + predicate("a.ocr_text")
		}
		prefix += `, global_hits AS MATERIALIZED (
        ` + rest + `
        ORDER BY ` + order + ` LIMIT 100
    )`
		hits = `SELECT * FROM initial
        WHERE priority=0 OR (SELECT count(*) FROM initial)=100
        UNION ALL
        SELECT * FROM global_hits
        WHERE (SELECT count(*) FROM initial)<100`
	}
	// Compute excerpts only for the final, ordered result.
	return prefix + `
    SELECT id,block_id,title,
        CASE WHEN priority=0 THEN title ELSE
            CASE WHEN priority=2 THEN '图片文字 · ' ELSE '' END ||
            substring(body FROM GREATEST(1,strpos(lower(body),lower($3::text))-24) FOR 125)
        END AS text
    FROM (
        ` + hits + `
        ORDER BY ` + order + " LIMIT 100) selected ORDER BY " + order, pattern
}

func (a *App) searchPages(w http.ResponseWriter, r *http.Request) error {
	params := r.URL.Query()
	q := strings.TrimSpace(params.Get("q"))
	// Accept either client's parameter names. A conflicting pair must
	// never silently widen the requested search.
	root := params.Get("root")
	if params.Has("rootId") {
		if params.Has("root") && !strings.EqualFold(root, params.Get("rootId")) {
			return fail(400, "搜索起始页不一致")
		}
		root = params.Get("rootId")
	}
	scoped := params.Has("root") || params.Has("rootId")
	if scoped && !validUUID(root) {
		return fail(400, "无效的搜索起始页")
	}
	kind := params.Get("kind")
	if params.Has("scope") {
		mapped, ok := map[string]string{"all": "", "title": "titles", "body": "body"}[params.Get("scope")]
		if !ok || params.Has("kind") && kind != mapped {
			return fail(400, "无效的搜索范围")
		}
		kind = mapped
	}
	if kind != "" && kind != "blocks" && kind != "titles" && kind != "body" {
		return fail(400, "无效的搜索类型")
	}
	dated := params.Has("from") || params.Has("until")
	if q == "" && !dated {
		return respond(w, 200, []searchHit{})
	}
	if utf8.RuneCountInString(q) > 500 || strings.ContainsRune(q, 0) {
		return fail(400, "搜索词无效或过长")
	}
	if q == "" {
		kind = "titles"
	}
	sql, pattern := searchQuery(q, scoped, dated, kind)
	switch params.Get("dateField") {
	case "created":
		if dated {
			sql = strings.ReplaceAll(sql, "updated_at", "created_at")
		}
	case "", "updated":
	default:
		return fail(400, "无效的日期类型")
	}
	args := []any{ownerID(r), pattern, q}
	if scoped {
		args = append(args, root)
	}
	if dated {
		// The browser resolves local midnights (including daylight-saving
		// transitions). Use a half-open interval and filter before LIMIT.
		from, errFrom := time.Parse(time.RFC3339, params.Get("from"))
		until, errUntil := time.Parse(time.RFC3339, params.Get("until"))
		if errFrom != nil || errUntil != nil || !from.Before(until) {
			return fail(400, "日期范围无效")
		}
		args = append(args, from, until)
	}
	rows, err := a.db.Query(r.Context(), sql, args...)
	if err != nil {
		return err
	}
	hits, err := pgx.CollectRows(rows, pgx.RowToStructByPos[searchHit])
	if err != nil {
		return err
	}
	return respond(w, 200, hits)
}
