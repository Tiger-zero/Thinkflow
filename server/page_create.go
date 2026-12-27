package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
)

type createKey struct {
	requestScope
	Key string `json:"key"`
}

type pageCreation struct {
	createKey
	Title         string          `json:"title"`
	ParentID      *string         `json:"parentId"`
	Doc           json.RawMessage `json:"doc"`
	SourcePageID  string          `json:"sourcePageId"`
	SourceVersion int             `json:"sourceVersion"`
	FromTemplate  bool            `json:"fromTemplate"`
	day           *localDay       // Only /today can assign a calendar date.
}

type creationResult struct {
	ID         string `json:"id"`
	InstanceID string `json:"instanceId"`
	Version    int    `json:"version"`
}

func (a *App) createPage(w http.ResponseWriter, r *http.Request) error {
	var body pageCreation
	if err := decode(r, &body); err != nil {
		return err
	}
	return a.resolveCreation(w, r, body)
}

func (a *App) todayPage(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		createKey
		localDay
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	return a.resolveCreation(w, r, pageCreation{createKey: body.createKey, Title: body.Date, day: &body.localDay})
}

func (body pageCreation) fingerprint() (string, error) {
	source := body.SourcePageID != "" || body.SourceVersion != 0 || body.FromTemplate
	if source && (!validUUID(body.SourcePageID) || body.SourceVersion < 1 || len(body.Doc) == 0) {
		return "", fail(400, "请选择有效的来源页面并确认正文。")
	}
	if !source && body.day == nil && body.createKey == (createKey{}) {
		return "", nil // Legacy client creating an ordinary page.
	}
	if !validRequestKey(body.Key) || body.BaseInstanceID == "" {
		return "", fail(400, "缺少站点标识或有效的建页请求键。")
	}
	return requestHash(body.Title, body.ParentID, body.Doc, body.SourcePageID, body.SourceVersion, body.FromTemplate, body.day)
}

// The tree lock already serializes page creation per account. Check the
// installation before consulting receipts, then replay before assigning IDs
// or rechecking mutable parents, template status and source revisions.
func (a *App) resolveCreation(w http.ResponseWriter, r *http.Request, body pageCreation) error {
	name, err := pageTitle(body.Title)
	if err != nil {
		return err
	}
	hash, err := body.fingerprint()
	if err != nil {
		return err
	}
	ctx, owner := r.Context(), actorID(r)
	reply := creationResult{Version: 1}
	status := http.StatusCreated
	err = a.write(ctx, func(tx pgx.Tx) error {
		if err := lockTree(ctx, tx, owner); err != nil {
			return err
		}
		settings, err := readPageSettings(ctx, tx, owner)
		if err != nil {
			return err
		}
		reply.InstanceID = settings.InstanceID
		if err := body.check(owner, reply.InstanceID); err != nil {
			return err
		}
		// Validate before looking up a mapping, including when yesterday's
		// page still exists or a delayed request arrives after midnight.
		if body.day != nil && *body.day != settings.localDay {
			return fail(409, "账号时区或日期已变化，请刷新后再打开今日页。")
		}
		if hash != "" {
			replay, err := body.lookup(ctx, tx, owner, hash, &reply)
			if err != nil {
				return err
			}
			if body.day != nil && reply.ID != "" {
				status = http.StatusOK
			}
			if replay {
				return nil
			}
		}
		if reply.ID == "" {
			id, err := body.insert(ctx, tx, owner, name)
			if err != nil {
				return err
			}
			reply.ID = id
		}
		if hash != "" {
			_, err = tx.Exec(ctx, `INSERT INTO page_create_requests(owner_id,instance_id,request_key,request_hash,page_id)
                VALUES($1,$2,$3,$4,$5)`, owner, reply.InstanceID, body.Key, hash, reply.ID)
		}
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, status, reply)
}

// A distinct key for an existing daily page still gets a receipt. This
// prevents an accidental reuse of the key for different content later.
func (body pageCreation) lookup(ctx context.Context, tx pgx.Tx, owner, hash string, reply *creationResult) (bool, error) {
	var previous string
	var deleted bool
	err := tx.QueryRow(ctx, `SELECT r.request_hash,p.id,p.deleted_at IS NOT NULL,p.head_version
        FROM page_create_requests r JOIN pages p ON p.id=r.page_id AND p.owner_id=r.owner_id
        WHERE r.owner_id=$1 AND r.instance_id=$2 AND r.request_key=$3`, owner, reply.InstanceID, body.Key).Scan(&previous, &reply.ID, &deleted, &reply.Version)
	replay := err == nil
	if replay && previous != hash {
		return false, fail(400, "请求键已用于其他内容")
	}
	if errors.Is(err, pgx.ErrNoRows) && body.day != nil {
		err = tx.QueryRow(ctx, `SELECT id,deleted_at IS NOT NULL,head_version FROM pages WHERE owner_id=$1 AND daily_date=$2::text::date`,
			owner, body.day.Date).Scan(&reply.ID, &deleted, &reply.Version)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if deleted {
		return false, fail(409, "页面已在回收站，请先恢复。")
	}
	// A creation retry acknowledges only v1. Opening today's page returns
	// its current head even if another session has saved new content.
	if body.day == nil {
		reply.Version = 1
	}
	return replay, nil
}

func (body pageCreation) insert(ctx context.Context, tx pgx.Tx, owner, name string) (string, error) {
	if err := checkParent(ctx, tx, owner, "", body.ParentID); err != nil {
		return "", err
	}
	if body.SourcePageID != "" {
		// Keep the revision stable until the copy and its receipt commit.
		var version int
		var template bool
		err := tx.QueryRow(ctx, `SELECT head_version,is_template FROM pages WHERE id=$1
            AND owner_id=$2 AND deleted_at IS NULL FOR SHARE`, body.SourcePageID, owner).Scan(&version, &template)
		if err != nil {
			return "", pageError(err)
		}
		if version != body.SourceVersion || (body.FromTemplate && !template) {
			return "", fail(409, "来源页面已变化，请重新预览后再创建。")
		}
	}
	if body.Doc == nil {
		body.Doc = json.RawMessage(defaultDoc)
	}
	doc, err := inspectDocument(body.Doc, true)
	if err != nil {
		return "", err
	}
	pos, err := nextPosition(ctx, tx, owner, body.ParentID)
	if err != nil {
		return "", err
	}
	var id string
	var date *string
	if body.day != nil {
		date = &body.day.Date
	}
	err = tx.QueryRow(ctx, `INSERT INTO pages(owner_id,parent_id,position,title,link_index_version,daily_date)
       VALUES($1,$2,$3,$4,1,$5::text::date) RETURNING id`, owner, body.ParentID, pos, name, date).Scan(&id)
	if err != nil {
		return "", err
	}
	return id, insertVersion(ctx, tx, owner, id, 1, doc, nil, nil)
}
