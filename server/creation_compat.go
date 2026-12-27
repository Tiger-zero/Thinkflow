package server

import (
	"crypto/sha256"
	"encoding/json"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
)

// The pre-merge S3 client journal stores the entire request, including a
// text key and the original instance. Keep its on-wire hashes stable so a
// delayed retry finds the receipt imported by migration 020.
type legacyCreation struct {
	requestScope
	SourcePageID  string `json:"sourcePageId"`
	SourceVersion int    `json:"sourceVersion"`
	FromTemplate  bool   `json:"fromTemplate"`
}

func legacyCreationKey(instance, key string) (string, error) {
	if !validUUID(instance) || key == "" || utf8.RuneCountInString(key) > 128 || strings.ContainsRune(key, 0) {
		return "", fail(400, "创建请求键或站点无效")
	}
	sum := sha256.Sum256([]byte(instance + "/" + key))
	return uuid.UUID(sum[:16]).String(), nil
}

func (in legacyCreation) bind(page *pageCreation, raw json.RawMessage, title string) error {
	if in == (legacyCreation{}) {
		return nil
	}
	if page.preview != nil {
		return fail(400, "请重新确认来源页面")
	}
	key, err := legacyCreationKey(in.BaseInstanceID, page.key)
	if err != nil {
		return err
	}
	if in.SourcePageID != "" || in.FromTemplate || in.SourceVersion != 0 {
		if !validUUID(in.SourcePageID) || in.SourceVersion < 1 || len(raw) == 0 {
			return fail(400, "请选择有效的来源页面并确认正文")
		}
		page.preview = &sourcePreview{ID: in.SourcePageID, Version: in.SourceVersion, Personal: in.FromTemplate}
	}
	page.scope = in.requestScope
	page.key = key
	page.fingerprint = creationDigest("", nil, title, page.ParentID, raw, in.SourcePageID, in.SourceVersion, in.FromTemplate, nil)
	return nil
}
