package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
)

func (a *App) registerSharing(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/sharing", a.handle(a.sharingStatus))
	mux.HandleFunc("PUT /api/sharing", a.handle(a.setSharing))
	mux.HandleFunc("POST /api/sharing/readers", a.handle(a.createReader))
	mux.HandleFunc("POST /api/pages/{id}/shares", a.handle(a.grantShare))
	mux.HandleFunc("DELETE /api/sharing/{id}", a.handle(a.revokeShare))
	mux.HandleFunc("GET /api/shared/{id}", a.signedIn(a.namedPage))
	mux.HandleFunc("GET /api/shared/{id}/assets/{asset}", a.signedIn(a.namedAsset))
}

func requireOwnedPage(ctx context.Context, db DBTX, owner, page string) error {
	var ok bool
	if err := db.QueryRow(ctx, "SELECT EXISTS(SELECT FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL)", page, owner).Scan(&ok); err != nil {
		return err
	}
	if !ok {
		return fail(404, "页面不存在")
	}
	return nil
}

type shareInfo struct {
	ID           string     `json:"id"`
	Username     string     `json:"username"`
	ExpiresAt    time.Time  `json:"expiresAt"`
	LastAccessAt *time.Time `json:"lastAccessAt,omitempty"`
}

func (a *App) sharingStatus(w http.ResponseWriter, r *http.Request) error {
	ctx, actor := r.Context(), ownerID(r)
	page := r.URL.Query().Get("pageId")
	if page != "" && !validUUID(page) {
		return fail(400, "无效的页面")
	}
	admin, err := isAdmin(ctx, a.db, actor)
	if err != nil {
		return err
	}
	var enabled bool
	var instance string
	var count int
	err = a.db.QueryRow(ctx, `SELECT sharing_enabled,`+instanceField+`,
   (SELECT count(*) FROM active_page_shares WHERE owner_id=$1) FROM users WHERE id=$1`, actor).Scan(&enabled, &instance, &count)
	if err != nil {
		return err
	}
	shares := []shareInfo{}
	if page != "" {
		if err := requireOwnedPage(ctx, a.db, actor, page); err != nil {
			return err
		}
		rows, err := a.db.Query(ctx, `SELECT s.id,u.username,s.expires_at,
      (SELECT max(occurred_at) FROM share_events WHERE share_id=s.id AND action='read')
      FROM active_page_shares s JOIN users u ON u.id=s.reader_id
      WHERE s.owner_id=$1 AND s.page_id=$2 ORDER BY s.expires_at,u.username`, actor, page)
		if err != nil {
			return err
		}
		shares, err = pgx.CollectRows(rows, pgx.RowToStructByPos[shareInfo])
		if err != nil {
			return err
		}
	}
	return respond(w, 200, M{"userId": actor, "instanceId": instance, "enabled": enabled, "admin": admin, "activeCount": count, "shares": shares})
}

// Lock the same account as the page tree so a concurrent grant cannot undo
// a disable or race a move to trash. Only the signed-in author can manage it.
func lockSharing(ctx context.Context, tx pgx.Tx, actor string, scope requestScope) (bool, error) {
	if scope.BaseUserID == "" || scope.BaseInstanceID == "" {
		return false, fail(400, "请刷新并核对账号和站点")
	}
	var enabled bool
	var instance string
	if err := tx.QueryRow(ctx, "SELECT sharing_enabled,"+instanceField+" FROM users WHERE id=$1 FOR NO KEY UPDATE", actor).Scan(&enabled, &instance); err != nil {
		return false, err
	}
	return enabled, scope.check(actor, instance)
}

func (a *App) setSharing(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		requestScope
		Enabled *bool
		Confirm bool
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	if body.Enabled == nil || (!*body.Enabled && !body.Confirm) {
		return fail(400, "请确认关闭并撤销全部分享")
	}
	ctx, actor := r.Context(), ownerID(r)
	err := a.write(ctx, func(tx pgx.Tx) error {
		if _, err := lockSharing(ctx, tx, actor, body.requestScope); err != nil {
			return err
		}
		if !*body.Enabled {
			if err := revokeShares(ctx, tx, actor, "disable", ""); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, "UPDATE users SET sharing_enabled=$2 WHERE id=$1", actor, *body.Enabled)
		return err
	})
	if err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (a *App) grantShare(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		requestScope
		Username string
		Hours    int
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	if err := checkUsername(body.Username); err != nil {
		return err
	}
	if body.Hours < 1 || body.Hours > 720 {
		return fail(400, "分享时长须为 1–720 小时")
	}
	ctx, actor, page := r.Context(), ownerID(r), r.PathValue("id")
	info := shareInfo{Username: body.Username}
	err := a.write(ctx, func(tx pgx.Tx) error {
		enabled, err := lockSharing(ctx, tx, actor, body.requestScope)
		if err != nil {
			return err
		}
		if !enabled {
			return fail(403, "请先开启只读分享")
		}
		if err := requireOwnedPage(ctx, tx, actor, page); err != nil {
			return err
		}
		var reader string
		var exists bool
		err = tx.QueryRow(ctx, `SELECT u.id,EXISTS(SELECT FROM active_page_shares s WHERE s.page_id=$1 AND s.reader_id=u.id)
    FROM users u WHERE username=$2`, page, body.Username).Scan(&reader, &exists)
		if errors.Is(err, pgx.ErrNoRows) {
			return fail(404, "未找到该读者账号")
		}
		if err != nil {
			return err
		}
		if reader == actor {
			return fail(400, "请指定其他账号")
		}
		if exists {
			return fail(409, "该账号已有有效授权，请刷新列表")
		}
		err = tx.QueryRow(ctx, `INSERT INTO page_shares(page_id,reader_id,expires_at)
    VALUES($1,$2,statement_timestamp()+$3::int*interval '1 hour') RETURNING id,expires_at`, page, reader, body.Hours).Scan(&info.ID, &info.ExpiresAt)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "INSERT INTO share_events(share_id,actor_id,reader_id,action) VALUES($1,$2,$3,'grant')", info.ID, actor, reader)
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, http.StatusCreated, info)
}

func (a *App) revokeShare(w http.ResponseWriter, r *http.Request) error {
	var scope requestScope
	if err := decode(r, &scope); err != nil {
		return err
	}
	ctx, actor := r.Context(), ownerID(r)
	err := a.write(ctx, func(tx pgx.Tx) error {
		if _, err := lockSharing(ctx, tx, actor, scope); err != nil {
			return err
		}
		return revokeShares(ctx, tx, actor, "revoke", r.PathValue("id"))
	})
	if err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// Revoke and record in the same transaction as the triggering action.
// Restore is the only system action. It has no actor and covers all authors.
func revokeShares(ctx context.Context, tx pgx.Tx, actor, reason, id string) error {
	tag, err := tx.Exec(ctx, `WITH revoked AS (
    UPDATE page_shares s SET revoked_at=statement_timestamp() FROM pages p
    WHERE s.page_id=p.id AND s.revoked_at IS NULL AND (
      ($2='restore' AND $1::text='') OR
      (p.owner_id=nullif($1,'')::uuid AND
       ($2='disable' OR ($2='trash' AND p.deleted_at IS NOT NULL) OR ($2='revoke' AND s.id=nullif($3,'')::uuid))))
    RETURNING s.id,s.reader_id)
    INSERT INTO share_events(share_id,actor_id,reader_id,action)
    SELECT id,nullif($1,'')::uuid,reader_id,$2 FROM revoked`, actor, reason, id)
	if err != nil {
		return err
	}
	if reason == "revoke" && tag.RowsAffected() == 0 {
		return fail(404, "授权不存在或已撤销")
	}
	return nil
}

// Restore upgrades the schema and invalidates every session before this step.
// Reissuing the same reader name will create a new ID.
func resetSharing(ctx context.Context, tx pgx.Tx) error {
	if err := revokeShares(ctx, tx, "", "restore", ""); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, "UPDATE users SET sharing_enabled=false WHERE sharing_enabled; DELETE FROM users WHERE is_reader")
	return err
}
