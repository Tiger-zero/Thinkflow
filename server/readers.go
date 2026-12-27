package server

import (
	"context"
	"encoding/base64"
	"net/http"

	"github.com/jackc/pgx/v5"
)

func isAdmin(ctx context.Context, db DBTX, userID string) (bool, error) {
	var allowed bool
	err := db.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM backup_settings WHERE admin_id=$1)", userID).Scan(&allowed)
	return allowed, err
}

// Creating a reader does not grant access. An owner must still explicitly
// grant the named account a time-limited share before it can sign in.
func (a *App) createReader(w http.ResponseWriter, r *http.Request) error {
	ctx, actor := r.Context(), ownerID(r)
	admin, err := isAdmin(ctx, a.db, actor)
	if err != nil {
		return err
	}
	if !admin {
		return fail(403, "仅站点管理员可创建只读账号")
	}
	if !a.limits.allow(r, "reader", 20) {
		return fail(429, "创建账号过于频繁，请稍后重试")
	}
	var body struct {
		requestScope
		Username string `json:"username"`
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	if err := checkUsername(body.Username); err != nil {
		return err
	}
	// Argon2 runs before the transaction to avoid holding a database lock.
	password := base64.RawURLEncoding.EncodeToString(randomBytes(24))
	hash, err := a.encodePassword(ctx, password)
	if err != nil {
		return err
	}
	err = a.write(ctx, func(tx pgx.Tx) error {
		enabled, err := lockSharing(ctx, tx, actor, body.requestScope)
		if err != nil {
			return err
		}
		if !enabled {
			return fail(403, "请先开启只读分享")
		}
		result, err := tx.Exec(ctx, `INSERT INTO users(username,password_hash,is_reader)
			VALUES ($1,$2,true) ON CONFLICT (username) DO NOTHING`, body.Username, hash)
		if err != nil {
			return err
		}
		if result.RowsAffected() == 0 {
			return fail(409, "该账号已存在，未修改原密码")
		}
		return nil
	})
	if err != nil {
		return err
	}
	return respond(w, http.StatusCreated, M{"username": body.Username, "password": password})
}
