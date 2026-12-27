package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

func hasReaderAccess(ctx context.Context, db DBTX, reader string) (bool, error) {
	var exists bool
	err := db.QueryRow(ctx, "SELECT EXISTS(SELECT FROM active_page_shares WHERE reader_id=$1)", reader).Scan(&exists)
	return exists, err
}

// The view is the only source of readable shares. Bind the grantee to the
// authenticated actor, never to a username or page ID supplied by the client.
const forReader = " WHERE s.id=$1 AND s.reader_id=$2"

func (a *App) readShare(r *http.Request, action string, read func(DBTX, string, string) error) error {
	ctx, id, reader := r.Context(), r.PathValue("id"), actorID(r)
	var err error
	if r.Method == http.MethodHead {
		// A visibility check should not fetch a document or create audit entries
		// every few seconds while a tab is open.
		err = read(a.db, id, reader)
	} else {
		// Only append an audit event. The backup's exported snapshot sees
		// either the whole event or none of it. No content or file changes,
		// so existing readers need not wait for the backup maintenance lock.
		err = pgx.BeginFunc(ctx, a.db, func(tx pgx.Tx) error {
			if err := read(tx, id, reader); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, "INSERT INTO share_events(share_id,actor_id,reader_id,action) VALUES ($1,$2,$2,$3)", id, reader, action)
			return err
		})
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return fail(404, "分享已失效，或当前账号无权查看")
	}
	return err
}

func (a *App) sharedPage(w http.ResponseWriter, r *http.Request) error {
	var version int
	var title string
	var expires time.Time
	var doc json.RawMessage
	err := a.readShare(r, "read", func(db DBTX, id, reader string) error {
		if r.Method == http.MethodHead {
			return db.QueryRow(r.Context(), "SELECT s.title,s.head_version FROM active_page_shares s"+forReader, id, reader).Scan(&title, &version)
		}
		return db.QueryRow(r.Context(), `SELECT s.title,s.head_version,s.expires_at,v.doc
   FROM active_page_shares s JOIN page_versions v ON (v.page_id,v.version)=(s.page_id,s.head_version)`+forReader, id, reader).Scan(&title, &version, &expires, &doc)
	})
	if err != nil {
		return err
	}
	revision, err := requestHash(title, version)
	if err != nil {
		return err
	}
	w.Header().Set("X-Share-Revision", revision)
	w.Header().Set("X-Share-Version", strconv.Itoa(version))
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return nil
	}
	return respond(w, http.StatusOK, M{"title": title, "version": version, "revision": revision, "expiresAt": expires, "doc": doc, "username": actor(r).Username})
}

func (a *App) sharedAsset(w http.ResponseWriter, r *http.Request) error {
	assetID := r.PathValue("asset")
	if !validUUID(assetID) {
		return fail(404, "附件不存在")
	}
	var file assetFile
	err := a.readShare(r, "asset", func(db DBTX, id, reader string) error {
		// The document's existing version_assets projection is the allow-list.
		// An older version or a different page of the same owner is insufficient.
		return file.scan(db.QueryRow(r.Context(), `SELECT a.name,a.mime,a.sha256,a.size
   FROM active_page_shares s JOIN version_assets va ON (va.page_id,va.version)=(s.page_id,s.head_version)
   JOIN assets a ON a.id=va.asset_id AND a.owner_id=s.owner_id`+forReader+" AND a.id=$3", id, reader, assetID))
	})
	if err != nil {
		return err
	}
	return a.serveAsset(w, r, file)
}
