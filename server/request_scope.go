package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

// Cached client data can outlive a session, an account switch or a restore.
// These values are preconditions only. Ownership always comes from the cookie.
type requestScope struct {
	BaseInstanceID string `json:"baseInstanceId"`
	BaseUserID     string `json:"baseUserId"`
}

func (s requestScope) check(owner, instance string) error {
	if (s.BaseUserID != "" && s.BaseUserID != owner) || (s.BaseInstanceID != "" && s.BaseInstanceID != instance) {
		return fail(409, "当前账号或站点已变化，请重新加载并核对内容。")
	}
	return nil
}

func (s requestScope) verify(ctx context.Context, db DBTX, owner string) error {
	var instance string
	if s.BaseInstanceID != "" {
		if err := db.QueryRow(ctx, "SELECT instance_id FROM backup_settings").Scan(&instance); err != nil {
			return err
		}
	}
	return s.check(owner, instance)
}

func validRequestKey(key string) bool {
	return key != "" && utf8.RuneCountInString(key) <= 128 && !strings.ContainsRune(key, 0)
}

func requestHash(parts ...any) (string, error) {
	input, err := json.Marshal(parts)
	if err != nil {
		return "", fail(400, "无效的请求内容")
	}
	digest := sha256.Sum256(input)
	return hex.EncodeToString(digest[:]), nil
}
