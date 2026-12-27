package server

import (
	"encoding/json"
	"testing"

	"github.com/Tiger-zero/New_Level/migrations"
	"github.com/google/uuid"
)

func TestCreationReceiptsUpgrade(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	ctx := t.Context()
	s := parsePageResult[pageSettings](t, c.call(t, "GET", "page-settings", nil, 200))
	id := c.create(t, "升级前已创建", nil)
	requestKey := uuid.NewString()
	// Original SHA-256 input for the S3 client, including null doc and day.
	hash := sessionDigest(`["升级前已创建",null,null,"",0,false,null]`)
	backupSQL(t, a, `CREATE TABLE page_create_requests(owner_id uuid,instance_id uuid,request_key text,request_hash text,page_id uuid)`)
	backupSQL(t, a, `INSERT INTO page_create_requests VALUES($1,$2,$3,$4,$5)`, s.UserID, s.InstanceID, requestKey, hash, id)
	sql, err := migrations.SQL.ReadFile("020_creation.sql")
	if err != nil {
		t.Fatal(err)
	}
	backupSQL(t, a, string(sql))
	req := M{"baseInstanceId": s.InstanceID, "baseUserId": s.UserID, "key": requestKey, "title": "升级前已创建", "parentId": nil}
	replay := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", req, 200))
	if replay.ID != id {
		t.Fatal("upgrade lost original receipt")
	}
	req["title"] = "不同内容"
	c.call(t, "POST", "pages", req, 409)
	// Changing instance leaves the old receipt inaccessible even if page
	// and account IDs are preserved. Only the new scope can reuse this key.
	next := uuid.NewString()
	backupSQL(t, a, "UPDATE backup_settings SET instance_id=$1", next)
	c.call(t, "POST", "pages", req, 409)
	req["baseInstanceId"] = next
	c.call(t, "POST", "pages", req, 201)
	var n int
	if err := a.db.QueryRow(ctx, "SELECT count(*) FROM pages").Scan(&n); err != nil || n != 2 {
		t.Fatal(n, err)
	}
}

func TestCreationLegacyPreviewAndToday(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	s := parsePageResult[pageSettings](t, c.call(t, "GET", "page-settings", nil, 200))
	id := c.create(t, "预览", nil)
	base := M{"key": "旧请求", "baseInstanceId": s.InstanceID, "sourcePageId": id, "sourceVersion": 1, "fromTemplate": true, "title": "旧副本", "doc": json.RawMessage(defaultDoc)}
	c.call(t, "POST", "pages", base, 409)
	c.call(t, "PATCH", "pages/"+id, M{"isTemplate": true, "baseInstanceId": s.InstanceID}, 200)
	c.call(t, "POST", "pages", base, 201)
	day := M{"key": "today/" + s.Date + "/" + s.TimeZone, "baseInstanceId": s.InstanceID, "baseUserId": s.UserID, "timeZone": s.TimeZone, "date": s.Date}
	first := parsePageResult[pageSnapshot](t, c.call(t, "POST", "today", day, 201))
	again := parsePageResult[pageSnapshot](t, c.call(t, "POST", "today", day, 200))
	if first.ID != again.ID || first.DailyDate != s.Date {
		t.Fatal("daily retry lost target")
	}
	day["key"] = "旧请求"
	c.call(t, "POST", "today", day, 409)
}
