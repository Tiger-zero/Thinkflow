package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func (a *App) registerPages(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/pages", a.handle(a.listPages))
	mux.HandleFunc("POST /api/pages", a.handle(a.createPage))
	mux.HandleFunc("POST /api/pages/import", a.handle(a.importPage))
	mux.HandleFunc("POST "+markdownImportPath, a.handle(a.importPage))
	mux.HandleFunc("GET /api/pages/{id}", a.handle(a.getPage))
	mux.HandleFunc("GET /api/pages/{id}/export.zip", a.handle(a.exportPage(a.exportZIP)))
	mux.HandleFunc("GET /api/pages/{id}/export.md", a.handle(a.exportPage(exportMarkdown)))
	mux.HandleFunc("PATCH /api/pages/{id}", a.handle(a.updatePage))
	mux.HandleFunc("DELETE /api/pages/{id}", a.handle(a.deletePage))
	mux.HandleFunc("POST /api/pages/{id}/restore", a.handle(a.restorePage))
	mux.HandleFunc("PUT /api/pages/{id}/content", a.handle(a.savePage))
	mux.HandleFunc("GET /api/pages/{id}/history", a.handle(a.listHistory))
	mux.HandleFunc("GET /api/pages/{id}/history/{version}", a.handle(a.getVersion))
	mux.HandleFunc("PATCH /api/pages/{id}/history/{version}", a.handle(a.pinVersion))
	mux.HandleFunc("POST /api/pages/{id}/history/{version}/restore", a.handle(a.savePage))
	mux.HandleFunc("GET /api/search", a.handle(a.searchPages))
}

const pageFields = "p.id,p.title,p.parent_id,p.deleted_at,p.position,p.head_version"
const instanceField = "(SELECT instance_id FROM backup_settings)"
const defaultDoc = `{"type":"doc","content":[{"type":"paragraph"}]}`

type pageMeta struct {
	ID        string     `json:"id"`
	Title     string     `json:"title"`
	ParentID  *string    `json:"parentId"`
	DeletedAt *time.Time `json:"deletedAt"`
	Position  int64      `json:"position"`
	Version   int        `json:"version"`
}
type pageSnapshot struct {
	pageMeta
	InstanceID string          `json:"instanceId"`
	Doc        json.RawMessage `json:"doc"`
	Outline    []outlineItem   `json:"outline"`
}

func (a *App) listPages(w http.ResponseWriter, r *http.Request) error {
	rows, err := a.db.Query(r.Context(), "SELECT "+pageFields+" FROM pages p WHERE owner_id=$1 ORDER BY p.position,p.id", ownerID(r))
	if err != nil {
		return err
	}
	pages, err := pgx.CollectRows(rows, pgx.RowToStructByPos[pageMeta])
	if err != nil {
		return err
	}
	return respond(w, 200, pages)
}

func (a *App) getPage(w http.ResponseWriter, r *http.Request) error {
	var page pageSnapshot
	var created time.Time
	ctx := r.Context()
	err := a.db.QueryRow(ctx, `SELECT `+pageFields+","+instanceField+`,v.doc,v.created_at
        FROM pages p JOIN page_versions v ON (v.page_id,v.version)=(p.id,p.head_version)
        WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL`, r.PathValue("id"), ownerID(r)).
		Scan(&page.ID, &page.Title, &page.ParentID, &page.DeletedAt, &page.Position, &page.Version, &page.InstanceID, &page.Doc, &created)
	if err != nil {
		return pageError(err)
	}
	if err := a.loadOutline(ctx, &page, created); err != nil {
		return err
	}
	return respond(w, 200, page)
}

func pageError(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return fail(404, "页面不存在")
	}
	return err
}

func pageTitle(title string) (string, error) {
	title = strings.TrimSpace(title)
	if title == "" || utf8.RuneCountInString(title) > 300 || strings.ContainsRune(title, 0) {
		return "", fail(400, "页名应为 1 到 300 个字符")
	}
	return title, nil
}

// Serialize all tree operations per owner so concurrent A→B and B→A moves
// cannot introduce a cycle. Retention takes locks in the same order.
func lockTree(ctx context.Context, tx pgx.Tx, owner string) error {
	_, err := tx.Exec(ctx, "SELECT id FROM users WHERE id=$1 FOR UPDATE", owner)
	return err
}

func checkParent(ctx context.Context, tx pgx.Tx, owner, moving string, parent *string) error {
	if parent == nil {
		return nil
	}
	if !validUUID(*parent) {
		return fail(400, "父页面不可用")
	}
	*parent = strings.ToLower(*parent)
	var exists, cycle bool
	err := tx.QueryRow(ctx, `WITH RECURSIVE chain AS (
        SELECT id,parent_id FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL
        UNION SELECT p.id,p.parent_id FROM pages p JOIN chain c ON p.id=c.parent_id WHERE p.owner_id=$2
    ) SELECT EXISTS(SELECT FROM chain), EXISTS(SELECT FROM chain WHERE id::text=$3)`, *parent, owner, moving).Scan(&exists, &cycle)
	if err != nil {
		return err
	}
	if !exists {
		return fail(400, "父页面不可用")
	}
	if cycle {
		return fail(400, "不能移入自身或子页面")
	}
	return nil
}

func nextPosition(ctx context.Context, tx pgx.Tx, owner string, parent *string) (int64, error) {
	var pos int64
	err := tx.QueryRow(ctx, `SELECT COALESCE(max(position),0)+1 FROM pages
        WHERE owner_id=$1 AND parent_id IS NOT DISTINCT FROM $2::uuid`, owner, parent).Scan(&pos)
	return pos, err
}

func (a *App) createPage(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		Title    string          `json:"title"`
		ParentID *string         `json:"parentId"`
		Doc      json.RawMessage `json:"doc"`
		CopyFrom *string         `json:"copyFrom"`
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	title, err := pageTitle(body.Title)
	if err != nil {
		return err
	}
	kind := "page"
	if body.CopyFrom != nil {
		if !validUUID(*body.CopyFrom) || body.Doc == nil {
			return fail(400, "缺少有效的来源页面或草稿")
		}
		kind = "copy"
	}
	c, err := newCreation(r, kind, body.CopyFrom != nil)
	if err != nil {
		return err
	}
	if body.Doc == nil {
		body.Doc = json.RawMessage(defaultDoc)
	}
	if err = c.fingerprint(title, body.ParentID, body.CopyFrom, body.Doc); err != nil {
		return err
	}
	var doc document
	if body.CopyFrom != nil {
		// The source ID only identifies self-links. A local draft may have
		// outlived its source page. All asset ownership is checked on insert.
		origin, err := a.documentOrigin(r)
		if err != nil {
			return err
		}
		copied, err := copyDocument(body.Doc, *body.CopyFrom, origin)
		if err != nil {
			return err
		}
		doc = copied
	} else {
		doc, err = inspectDocument(body.Doc, true)
		if err != nil {
			return err
		}
	}
	return a.writePage(w, r, c, title, body.ParentID, doc, nil, nil)
}

func (a *App) updatePage(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		Title    json.RawMessage `json:"title"`
		ParentID json.RawMessage `json:"parentId"`
		Position json.RawMessage `json:"position"`
		Move     json.RawMessage `json:"move"`
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	ctx, owner, id := r.Context(), ownerID(r), r.PathValue("id")
	if body.Move != nil && (body.Position != nil || body.ParentID != nil) {
		return fail(400, "不能同时指定相对移动和绝对位置")
	}
	move, err := parsePageMove(body.Move, body.Position, id)
	if err != nil {
		return err
	}
	err = a.write(ctx, func(tx pgx.Tx) error {
		if err := lockTree(ctx, tx, owner); err != nil {
			return err
		}
		var title string
		var parent *string
		var pos int64
		err := tx.QueryRow(ctx, "SELECT title,parent_id,position FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL", id, owner).Scan(&title, &parent, &pos)
		if err != nil {
			return pageError(err)
		}
		if body.Title != nil {
			var newTitle string
			if json.Unmarshal(body.Title, &newTitle) != nil {
				return fail(400, "页名格式无效")
			}
			title, err = pageTitle(newTitle)
			if err != nil {
				return err
			}
		}
		next := parent
		if body.ParentID != nil {
			// Absent = leave the page in place. Explicit null = move to root.
			next = nil
			if json.Unmarshal(body.ParentID, &next) != nil {
				return fail(400, "父页面不可用")
			}
		} else if move != nil && move.target != "" {
			next, err = move.destination(ctx, tx, owner)
			if err != nil {
				return err
			}
		}
		if (next == nil) != (parent == nil) || (next != nil && !strings.EqualFold(*next, *parent)) {
			if err := checkParent(ctx, tx, owner, id, next); err != nil {
				return err
			}
			parent = next
			if move == nil {
				pos, err = nextPosition(ctx, tx, owner, parent)
				if err != nil {
					return err
				}
			}
		}
		if move != nil {
			pos, err = move.reorder(ctx, tx, owner, id, parent)
			if err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE pages SET title=$1,parent_id=$2,position=$3,updated_at=now()
            WHERE id=$4 AND (title,parent_id,position) IS DISTINCT FROM ($1,$2,$3)`, title, parent, pos, id)
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, 200, M{"id": id})
}

func (a *App) deletePage(w http.ResponseWriter, r *http.Request) error {
	ctx, owner, id := r.Context(), ownerID(r), r.PathValue("id")
	var deleted int64
	err := a.write(ctx, func(tx pgx.Tx) error {
		if err := lockTree(ctx, tx, owner); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `WITH RECURSIVE tree AS (
            SELECT id FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL
            UNION ALL SELECT p.id FROM pages p JOIN tree ON p.parent_id=tree.id WHERE p.owner_id=$2 AND p.deleted_at IS NULL
        ) UPDATE pages SET deleted_at=now(),delete_batch=$3 WHERE id IN (SELECT id FROM tree)`, id, owner, uuid.NewString())
		if err != nil {
			return err
		}
		deleted = tag.RowsAffected()
		if deleted == 0 {
			return fail(404, "页面不存在")
		}
		return nil
	})
	if err != nil {
		return err
	}
	return respond(w, 200, M{"deleted": deleted})
}

func (a *App) restorePage(w http.ResponseWriter, r *http.Request) error {
	ctx, owner, id := r.Context(), ownerID(r), r.PathValue("id")
	var restored []string
	err := a.write(ctx, func(tx pgx.Tx) error {
		if err := lockTree(ctx, tx, owner); err != nil {
			return err
		}
		var parent *string
		var batch string
		var orphan bool
		err := tx.QueryRow(ctx, `SELECT p.parent_id,p.delete_batch,p.parent_id IS NOT NULL AND NOT EXISTS(
            SELECT FROM pages live WHERE live.id=p.parent_id AND live.owner_id=$2 AND live.deleted_at IS NULL)
            FROM pages p WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NOT NULL`, id, owner).Scan(&parent, &batch, &orphan)
		if errors.Is(err, pgx.ErrNoRows) {
			return fail(404, "回收站中没有此页")
		}
		if err != nil {
			return err
		}
		if orphan {
			parent = nil
			pos, err := nextPosition(ctx, tx, owner, nil)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, "UPDATE pages SET parent_id=NULL,position=$2 WHERE id=$1", id, pos); err != nil {
				return err
			}
		}
		rows, err := tx.Query(ctx, `WITH RECURSIVE tree AS (SELECT id FROM pages WHERE id=$1
            UNION ALL SELECT p.id FROM pages p JOIN tree ON p.parent_id=tree.id WHERE p.delete_batch=$2 AND p.owner_id=$3)
            UPDATE pages SET deleted_at=NULL,delete_batch=NULL WHERE id IN (SELECT id FROM tree) RETURNING id`, id, batch, owner)
		if err != nil {
			return err
		}
		restored, err = pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		// Restore the root into its former slot. Shift collisions to the right,
		// while preserving gaps for unrelated pages still in the trash.
		_, err = tx.Exec(ctx, `WITH ranked AS (
             SELECT id,parent_id,position,
                row_number() OVER (PARTITION BY parent_id ORDER BY position,(id=$1) DESC,id) AS ord
             FROM pages WHERE owner_id=$2 AND deleted_at IS NULL
                AND (parent_id IS NOT DISTINCT FROM $3::uuid OR parent_id=ANY($4::text[]::uuid[]))
            ), repaired AS (
             SELECT id,ord + max(position-ord) OVER (PARTITION BY parent_id ORDER BY ord) AS pos FROM ranked
            ) UPDATE pages p SET position=r.pos FROM repaired r WHERE p.id=r.id AND p.position<>r.pos`, id, owner, parent, restored)
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, 200, M{"id": id, "restored": len(restored)})
}
