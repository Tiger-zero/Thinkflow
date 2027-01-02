package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type creation struct {
	owner, kind, key, id, instance string
	hash                           []byte
}

var creationKey = regexp.MustCompile(`^[!-~]{1,128}$`)

func newCreation(r *http.Request, kind string, required bool) (*creation, error) {
	keys := r.Header.Values("Idempotency-Key")
	if len(keys) == 0 && !required {
		return &creation{owner: ownerID(r), kind: kind}, nil
	}
	if len(keys) != 1 || !creationKey.MatchString(keys[0]) {
		return nil, fail(400, "缺少或无效的请求键")
	}
	return &creation{owner: ownerID(r), kind: kind, key: keys[0]}, nil
}

// The request hash excludes multipart boundaries and newly generated IDs.
func (c *creation) fingerprint(fields ...any) error {
	if c.key == "" {
		return nil
	}
	raw, err := json.Marshal(fields)
	if err != nil {
		return fail(400, "无效的创建请求")
	}
	sum := sha256.Sum256(raw)
	c.hash = sum[:]
	return nil
}

// ON CONFLICT waits for a concurrent request to commit or roll back. A new
// statement sees its committed receipt under PostgreSQL's READ COMMITTED.
func (c *creation) claim(ctx context.Context, tx pgx.Tx) (replay bool, err error) {
	if err := tx.QueryRow(ctx, "SELECT instance_id FROM backup_settings").Scan(&c.instance); err != nil {
		return false, err
	}
	if c.key == "" {
		return false, nil
	}
	tag, err := tx.Exec(ctx, `INSERT INTO creation_receipts(owner_id,instance_id,kind,request_key,request_hash,result_id)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, c.owner, c.instance, c.kind, c.key, c.hash, c.id)
	if err != nil || tag.RowsAffected() == 1 {
		return false, err
	}
	return true, c.lookup(ctx, tx)
}

func (c *creation) lookup(ctx context.Context, db DBTX) error {
	var hash []byte
	err := db.QueryRow(ctx, `SELECT request_hash,result_id,instance_id FROM creation_receipts
        WHERE owner_id=$1 AND instance_id=`+instanceField+` AND kind=$2 AND request_key=$3`, c.owner, c.kind, c.key).Scan(&hash, &c.id, &c.instance)
	if err != nil {
		return err
	}
	if !bytes.Equal(hash, c.hash) {
		return fail(409, "此请求键已用于其他内容，请核对后重新操作")
	}
	return nil
}

func (c *creation) pageResult(w http.ResponseWriter) error {
	return respond(w, 201, M{"id": c.id, "instanceId": c.instance, "version": 1})
}

func (a *App) documentOrigin(r *http.Request) (string, error) {
	u, err := url.Parse(a.expectedOrigin(r))
	if err != nil || u.Hostname() == "" || u.User != nil || u.Path != "" {
		return "", fail(400, "无效的站点地址")
	}
	return portableOrigin(u), nil
}

func (a *App) writeCreatedPage(w http.ResponseWriter, r *http.Request, c *creation, title string, parent *string, doc document, stage *assetStage, files []stagedAsset) error {
	ctx := r.Context()
	c.id = uuid.NewString()
	err := a.write(ctx, func(tx pgx.Tx) error {
		if err := lockTree(ctx, tx, c.owner); err != nil {
			return err
		}
		if err := checkWorkspace(r, tx); err != nil {
			return err
		}
		if replay, err := c.claim(ctx, tx); err != nil || replay {
			return err
		}
		if err := checkParent(ctx, tx, c.owner, "", parent); err != nil {
			return err
		}
		pos, err := nextPosition(ctx, tx, c.owner, parent)
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO pages(id,owner_id,parent_id,position,title) VALUES($1,$2,$3,$4,$5)`, c.id, c.owner, parent, pos, title); err != nil {
			return err
		}
		if len(files) > 0 {
			_, err = tx.CopyFrom(ctx, pgx.Identifier{"assets"}, []string{"id", "owner_id", "name", "mime", "size", "sha256"}, pgx.CopyFromSlice(len(files), func(i int) ([]any, error) {
				f := files[i]
				return []any{f.ID, c.owner, f.Name, f.MIME, f.Size, f.SHA256}, nil
			}))
			if err != nil {
				return err
			}
		}
		if err := insertVersion(ctx, tx, c.owner, c.id, 1, doc, versionRequest{}); err != nil {
			return err
		}
		if len(files) > 0 {
			return stage.publish(ctx, c.instance, files)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if stage != nil {
		stage.committed = true
	}
	return c.pageResult(w)
}

// The source ID only identifies self-links. A draft may outlive its
// source page. insertVersion validates ownership of every referenced asset.
func (a *App) createDraftPage(w http.ResponseWriter, r *http.Request, title string, parent, source *string, raw json.RawMessage) error {
	kind := "page"
	if source != nil {
		if !validUUID(*source) || raw == nil {
			return fail(400, "缺少有效的来源页面或草稿")
		}
		kind = "copy"
	}
	c, err := newCreation(r, kind, true)
	if err != nil {
		return err
	}
	if raw == nil {
		raw = json.RawMessage(defaultDoc)
	}
	if err = c.fingerprint(title, parent, source, raw); err != nil {
		return err
	}
	var doc document
	if source == nil {
		doc, err = inspectDocument(raw, true)
	} else {
		origin, errOrigin := a.documentOrigin(r)
		if errOrigin != nil {
			return errOrigin
		}
		doc, err = copyDocument(raw, *source, origin)
	}
	if err != nil {
		return err
	}
	return a.writeCreatedPage(w, r, c, title, parent, doc, nil, nil)
}
