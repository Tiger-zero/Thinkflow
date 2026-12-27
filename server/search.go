package server

import (
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

type searchHit struct {
	PageID  string  `json:"pageId"`
	BlockID *string `json:"blockId"`
	Title   string  `json:"title"`
	Text    string  `json:"text"`
}

func searchQuery(owner, term, scope, rootID string) (string, pgx.NamedArgs) {
	// The GIN trigram index cannot narrow one- and two-character searches.
	// Use literal matching there, and escape SQL wildcard characters for LIKE.
	trigram := utf8.RuneCountInString(term) >= 3
	pattern := term
	if trigram {
		pattern = "%" + strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(term) + "%"
	}
	predicate := func(column string) string {
		if trigram {
			return "lower(" + column + ") LIKE lower(@pattern::text)"
		}
		return "strpos(lower(" + column + "),lower(@pattern::text))>0"
	}

	// Only walk a subtree when requested. Check visibility at every level,
	// before either hit source contributes to the shared result limit.
	const visible = "p.owner_id=@owner AND p.deleted_at IS NULL"
	prefix, filter := "", visible
	if rootID != "" {
		prefix = `WITH RECURSIVE tree AS (
            SELECT p.id FROM pages p WHERE p.id=@root AND ` + visible + `
            UNION SELECT p.id FROM pages p JOIN tree t ON p.parent_id=t.id WHERE ` + visible + `
        ) `
		filter += " AND p.id IN (SELECT id FROM tree)"
	}
	var sources []string
	if scope != "body" {
		sources = append(sources, `SELECT p.id,NULL::uuid,p.title,p.title,0,0
            FROM pages p WHERE `+filter+" AND "+predicate("p.title"))
	}
	if scope != "title" {
		sources = append(sources, `SELECT p.id,b.id,p.title,
            substring(b.body FROM GREATEST(1,strpos(lower(b.body),lower(@term::text))-24) FOR 125),1,b.ordinal
            FROM blocks b JOIN pages p ON b.page_id=p.id
            WHERE `+filter+" AND "+predicate("b.body"))
	}
	query := prefix + `SELECT id,block_id,title,text FROM (` + strings.Join(sources, " UNION ALL ") + `
        ) hits(id,block_id,title,text,priority,ordinal) ORDER BY priority,title,id,ordinal LIMIT 100`
	return query, pgx.NamedArgs{"owner": owner, "root": rootID, "term": term, "pattern": pattern}
}

func (a *App) searchPages(w http.ResponseWriter, r *http.Request) error {
	params := r.URL.Query()
	q := strings.TrimSpace(params.Get("q"))
	if q == "" {
		return respond(w, 200, []searchHit{})
	}
	if utf8.RuneCountInString(q) > 500 || strings.ContainsRune(q, 0) {
		return fail(400, "搜索词无效或过长")
	}
	scope, rootID := params.Get("scope"), params.Get("rootId")
	if scope != "" && scope != "all" && scope != "title" && scope != "body" {
		return fail(400, "搜索范围无效")
	}
	if rootID != "" && !validUUID(rootID) {
		return fail(400, "搜索起始页面无效")
	}
	sql, args := searchQuery(actorID(r), q, scope, rootID)
	rows, err := a.db.Query(r.Context(), sql, args)
	if err != nil {
		return err
	}
	hits, err := pgx.CollectRows(rows, pgx.RowToStructByPos[searchHit])
	if err != nil {
		return err
	}
	return respond(w, 200, hits)
}
