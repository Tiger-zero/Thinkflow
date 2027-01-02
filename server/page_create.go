package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
)

func (a *App) createPage(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		legacyCreation
		CopyFrom *string         `json:"copyFrom"`
		Key      string          `json:"key"`
		Preview  *sourcePreview  `json:"preview"`
		Title    string          `json:"title"`
		ParentID *string         `json:"parentId"`
		Doc      json.RawMessage `json:"doc"`
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	name, err := pageTitle(body.Title)
	if err != nil {
		return err
	}
	// The upload/import client sends the immutable draft with an HTTP
	// idempotency key. Keep template previews and journaled body keys on
	// their original path so neither protocol can bypass the other's checks.
	if body.CopyFrom != nil || len(r.Header.Values("Idempotency-Key")) > 0 {
		if body.Preview != nil || body.Key != "" || body.legacyCreation != (legacyCreation{}) {
			return fail(400, "请勿混用创建请求格式")
		}
		return a.createDraftPage(w, r, name, body.ParentID, body.CopyFrom, body.Doc)
	}
	if body.Preview != nil && (body.Doc == nil || body.Key == "" || !body.Preview.valid()) {
		return fail(400, "请选择有效的来源页面并确认正文")
	}
	page := pageCreation{
		pageMeta: pageMeta{Title: name, ParentID: body.ParentID},
		preview:  body.Preview, key: body.Key,
	}
	if err := body.bind(&page, body.Doc, body.Title); err != nil {
		return err
	}
	if body.Doc == nil {
		body.Doc = json.RawMessage(defaultDoc)
	}
	return a.createPageFromDoc(w, r, page, body.Doc)
}

func (a *App) todayPage(w http.ResponseWriter, r *http.Request) error {
	type calendarDay struct {
		Date     string `json:"date"`
		TimeZone string `json:"timeZone"`
	}
	var body struct {
		requestScope
		calendarDay
		Key string          `json:"key"`
		Doc json.RawMessage `json:"doc"`
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	day, err := time.Parse(time.DateOnly, body.Date)
	if err != nil || day.Year() == 0 {
		return fail(400, "请提供 YYYY-MM-DD 格式的有效日期")
	}
	page := pageCreation{
		pageMeta: pageMeta{Title: body.Date, DailyDate: body.Date},
		day:      &day, timeZone: body.TimeZone, scope: body.requestScope,
	}
	if r.URL.Path == "/api/today" {
		// The S3 client used a different path and a stable text request key.
		if body.TimeZone == "" || body.Doc != nil {
			return fail(400, "请确认账号时区")
		}
		page.key, err = legacyCreationKey(body.BaseInstanceID, body.Key)
		if err != nil {
			return err
		}
		page.fingerprint = creationDigest("", nil, body.Date, nil, nil, "", 0, false, body.calendarDay)
		body.Doc = json.RawMessage(defaultDoc)
	}
	return a.createPageFromDoc(w, r, page, body.Doc)
}

func (a *App) createPageFromDoc(w http.ResponseWriter, r *http.Request, page pageCreation, raw json.RawMessage) error {
	if page.key != "" && !validUUID(page.key) {
		return fail(400, "创建请求键无效")
	}
	if page.key != "" && page.fingerprint == "" {
		page.fingerprint = creationDigest("create:", page.preview, page.Title, page.ParentID, raw)
	}
	doc, err := inspectDocument(raw, true)
	if err != nil {
		return err
	}
	page.doc = doc
	return a.commitCreation(w, r, page)
}

type pageCreation struct {
	pageMeta
	key, fingerprint     string
	day                  *time.Time
	timeZone             string
	preview              *sourcePreview
	doc                  document
	sourceID, instanceID string
	scope                requestScope
}

// Serialize against tree changes and other requests with the same key.
// Resolve a template only for the first attempt, never for a replay.
func (a *App) commitCreation(w http.ResponseWriter, r *http.Request, page pageCreation) error {
	ctx, owner := r.Context(), ownerID(r)
	status := http.StatusCreated
	err := a.write(ctx, func(tx pgx.Tx) error {
		if err := lockTree(ctx, tx, owner); err != nil {
			return err
		}
		if err := page.scope.verify(r, tx); err != nil {
			return err
		}
		// Existing clients only send a device date. New clients confirm
		// the account date under the same tree lock as timezone changes.
		if page.day != nil && page.timeZone != "" {
			settings, err := readPageSettings(ctx, tx, owner)
			if err != nil {
				return err
			}
			if settings.TimeZone != page.timeZone || settings.Date != page.DailyDate {
				return fail(409, "账号时区或日期已变化，请重新打开今日速记")
			}
		}
		var replay string
		if page.key != "" {
			var err error
			replay, err = previousAction(ctx, tx, owner, page.key, page.fingerprint)
			if err != nil {
				return err
			}
			if replay != "" && page.day == nil {
				page.ID = replay
				status = http.StatusOK
				return pageError(tx.QueryRow(ctx, "SELECT head_version,"+instanceField+
					" FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL", replay, owner).Scan(&page.Version, &page.instanceID))
			}
		}
		if page.day != nil {
			err := tx.QueryRow(ctx, "SELECT "+pageFields+","+instanceField+" FROM pages p WHERE owner_id=$1 AND daily_date=$2", owner, page.day).
				Scan(&page.ID, &page.Title, &page.ParentID, &page.DeletedAt, &page.Position, &page.Version, &page.IsTemplate, &page.DailyDate, &page.instanceID)
			if err == nil {
				if page.DeletedAt != nil {
					return fail(409, "今日速记已在回收站，请先恢复")
				}
				status = http.StatusOK
				if page.key != "" && replay == "" {
					return recordAction(ctx, tx, owner, page.key, page.fingerprint, page.ID)
				}
				return nil
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			page.ParentID, page.doc, err = dailyDefaults(ctx, tx, owner, page.doc, a.expectedOrigin(r))
			if err != nil {
				return err
			}
		}
		return page.insert(ctx, tx, owner, a.expectedOrigin(r))
	})
	if err != nil {
		return err
	}
	if page.day != nil {
		return respond(w, status, struct {
			pageMeta
			InstanceID string `json:"instanceId"`
		}{page.pageMeta, page.instanceID})
	}
	return respond(w, status, M{"id": page.ID, "instanceId": page.instanceID, "version": page.Version})
}

func (page *pageCreation) insert(ctx context.Context, tx pgx.Tx, owner, origin string) error {
	var raw json.RawMessage
	// Turning the pilot off only blocks new operations. Committed receipts
	// have already been resolved by commitCreation.
	if page.sourceID != "" && !templateCopyEnabled() {
		return fail(409, "服务端模板复制已停用，请先核实创建结果")
	}
	if page.sourceID != "" || page.preview != nil {
		source, err := page.readTemplate(ctx, tx, owner)
		if err != nil {
			return err
		}
		raw = source
	}
	if err := checkParent(ctx, tx, owner, "", page.ParentID); err != nil {
		return err
	}
	if page.sourceID != "" {
		doc, err := cloneTemplateDoc(raw, page.sourceID, origin)
		if err != nil {
			return err
		}
		page.doc = doc
	}
	pos, err := nextPosition(ctx, tx, owner, page.ParentID)
	if err != nil {
		return err
	}
	page.Position = pos
	err = tx.QueryRow(ctx, `INSERT INTO pages(owner_id,parent_id,position,title,daily_date)
            VALUES($1,$2,$3,$4,$5) RETURNING id,head_version,`+instanceField, owner, page.ParentID, pos, page.Title, page.day).
		Scan(&page.ID, &page.Version, &page.instanceID)
	if err != nil {
		return err
	}
	if err := insertVersion(ctx, tx, owner, page.ID, page.Version, page.doc, versionRequest{}); err != nil {
		return err
	}
	if page.key != "" {
		return recordAction(ctx, tx, owner, page.key, page.fingerprint, page.ID)
	}
	return nil
}
