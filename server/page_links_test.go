package server

import (
	"encoding/json"
	"os/exec"
	"strings"
	"testing"

	"github.com/Tiger-zero/New_Level/migrations"
	"github.com/google/uuid"
)

func linkText(text, href string, marks ...editorMark) editorNode {
	return editorNode{Type: "text", Text: text, Marks: append(marks, editorMark{Type: "link", Attrs: M{"href": href}})}
}

func linkParagraph(id string, content ...editorNode) editorNode {
	return editorNode{Type: "paragraph", Attrs: M{"id": id}, Content: content}
}

func (c pagesClient) linkPage(t *testing.T, title string, blocks ...editorNode) pageSnapshot {
	t.Helper()
	return parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": title, "doc": editorNode{Type: "doc", Content: blocks}}, 201))
}

type linkResult struct {
	Ready   bool
	HasMore bool
	Items   []struct {
		PageID, Title, BlockID, Text string
		TargetBlockID                *string
	}
}

func (c pagesClient) links(t *testing.T, target, query string, count int) linkResult {
	t.Helper()
	got := parsePageResult[linkResult](t, c.call(t, "GET", "pages/"+target+"/backlinks"+query, nil, 200))
	if !got.Ready || got.Items == nil || len(got.Items) != count {
		t.Fatalf("unexpected backlinks for %s%s: %+v", target, query, got)
	}
	return got
}

func TestBacklinks(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	targetBlock, sourceBlock, second := uuid.NewString(), uuid.NewString(), uuid.NewString()
	target := c.linkPage(t, "安装手册", linkParagraph(targetBlock))
	href := "/p/" + target.ID
	block := href + "#b-" + targetBlock
	// Two styled runs of one link belong to the paragraph inside the quote.
	quote := editorNode{Type: "blockquote", Content: []editorNode{
		linkParagraph(sourceBlock, linkText("参考", block), linkText("手册", "/p/"+strings.ToUpper(target.ID)+"#b-"+strings.ToUpper(targetBlock), editorMark{Type: "bold"})),
	}}
	source := c.linkPage(t, "第一份", quote, linkParagraph(second, linkText("另见", href), linkText("下文", href)),
		linkParagraph(uuid.NewString(), linkText("绝对链接", "https://example.org"+block), linkText("页内", "#b-"+second), linkText("错误归属", href+"#b-"+sourceBlock)))
	other.linkPage(t, "不可见", linkParagraph(uuid.NewString(), linkText("机密", block)))
	base := "pages/" + source.ID
	path := "pages/" + target.ID + "/backlinks"
	filter := "?blockId=" + targetBlock
	all := c.links(t, target.ID, "", 2)
	first, last := all.Items[0], all.Items[1]
	if all.HasMore || first.PageID != source.ID || first.BlockID != sourceBlock || first.Title != "第一份" || first.Text != "参考手册" ||
		first.TargetBlockID == nil || *first.TargetBlockID != targetBlock || last.BlockID != second || last.TargetBlockID != nil {
		t.Fatalf("wrong projection: %+v", all)
	}
	if pg := c.links(t, target.ID, "?limit=1", 1); !pg.HasMore || pg.Items[0].BlockID != sourceBlock {
		t.Fatal(pg)
	}
	if pg := c.links(t, target.ID, "?limit=1&offset=1", 1); pg.HasMore || pg.Items[0].BlockID != second {
		t.Fatal(pg)
	}
	c.links(t, target.ID, filter, 1)
	c.links(t, target.ID, "?blockId=&offset=2", 0)
	other.call(t, "GET", path, nil, 404)
	other.call(t, "GET", path+filter, nil, 404)
	c.call(t, "GET", path+"?blockId="+sourceBlock, nil, 404)
	for _, query := range []string{"?limit=0", "?limit=101", "?offset=-1", "?offset=1000001", "?offset=oops", "?blockId=wrong"} {
		c.call(t, "GET", path+query, nil, 400)
	}
	folder := c.create(t, "目录", nil)
	c.call(t, "PATCH", base, M{"title": "新页名", "parentId": folder}, 200)
	if got := c.links(t, target.ID, filter, 1); got.Items[0].Title != "新页名" {
		t.Fatal(got)
	}
	for _, id := range []string{source.ID, target.ID} {
		c.call(t, "DELETE", "pages/"+id, nil, 200)
		if id == target.ID {
			c.call(t, "GET", path, nil, 404)
		} else {
			c.links(t, target.ID, "", 0)
		}
		c.call(t, "POST", "pages/"+id+"/restore", nil, 200)
		c.links(t, target.ID, "", 2)
	}
	// A save that would claim another page's block must leave old links intact.
	update := M{"baseVersion": 1, "baseInstanceId": source.InstanceID, "key": "edit",
		"doc": editorNode{Type: "doc", Content: []editorNode{linkParagraph(targetBlock)}}}
	c.call(t, "PUT", base+"/content", update, 400)
	c.links(t, target.ID, "", 2)
	update["doc"] = editorNode{Type: "doc", Content: []editorNode{
		linkParagraph(sourceBlock, linkText("自身", "/p/"+source.ID), linkText("自身段落", "/p/"+source.ID+"#b-"+sourceBlock)),
	}}
	c.call(t, "PUT", base+"/content", update, 200)
	c.links(t, source.ID, "", 0)
	c.links(t, target.ID, "", 0)
	restore := M{"baseVersion": 2, "baseInstanceId": source.InstanceID, "key": "restore"}
	c.call(t, "POST", base+"/history/1/restore", restore, 200)
	c.call(t, "POST", base+"/history/1/restore", restore, 200)
	c.call(t, "PUT", base+"/content", update, 200)
	c.links(t, target.ID, "", 2)
	// Removing a referenced block hides that edge only. Restore revives it.
	c.call(t, "PUT", "pages/"+target.ID+"/content", M{"baseVersion": 1, "baseInstanceId": target.InstanceID, "key": "remove", "doc": json.RawMessage(defaultDoc)}, 200)
	c.call(t, "GET", path+filter, nil, 404)
	c.links(t, target.ID, "", 1)
	c.call(t, "POST", "pages/"+target.ID+"/history/1/restore", restore, 200)
	c.links(t, target.ID, "", 2)
	// Force an error after removing the old index. Reads should still see
	// the original blocks and links once the maintenance transaction fails.
	backupSQL(t, a, "ALTER TABLE page_links ADD CONSTRAINT test_stop CHECK (false) NOT VALID")
	if _, err := a.reindex(t.Context()); err == nil {
		t.Fatal("expected reindex to fail")
	}
	c.links(t, target.ID, "", 2)
	backupSQL(t, a, "ALTER TABLE page_links DROP CONSTRAINT test_stop")
	backupSQL(t, a, "DELETE FROM page_links; DELETE FROM blocks")
	if _, err := a.reindex(t.Context()); err != nil {
		t.Fatal(err)
	}
	c.links(t, target.ID, "", 2)
	c.links(t, target.ID, filter, 1)

	t.Run("backup and restore", func(t *testing.T) {
		restored, client := restorePageFixture(t, a, target.ID)
		if got := client.links(t, target.ID, "", 2); got.Items[0].BlockID != sourceBlock || got.Items[1].BlockID != second {
			t.Fatal(got)
		}
		if _, err := restored.reindex(t.Context()); err != nil {
			t.Fatal(err)
		}
		client.links(t, target.ID, filter, 1)
	})
}

func restorePageFixture(t *testing.T, a *App, targetID string) (*App, pagesClient) {
	t.Helper()
	for _, tool := range []string{"pg_dump", "pg_restore"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip("install PostgreSQL client tools for backup tests")
		}
	}
	id, err := a.performBackup(t.Context(), false, "")
	if err != nil {
		t.Fatal(err)
	}
	restored := testEmptyApp(t)
	restored.backupDir = a.backupDir
	if err := restored.backupCommand(t.Context(), []string{"restore", id}); err != nil {
		t.Fatal(err)
	}
	if err := restored.migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	// Restore invalidates old sessions. Give this fixture's new session to the original owner.
	client := newPagesClient(t, restored)
	backupSQL(t, restored, "UPDATE auth_sessions SET user_id=(SELECT owner_id FROM pages WHERE id=$1) WHERE token_hash=$2", targetID, sessionDigest(client.cookie.Value))

	return restored, client
}

func TestBacklinksUpgrade(t *testing.T) {
	a := testEmptyApp(t)
	sql, err := migrations.SQL.ReadFile("001_thinkflow.sql")
	if err != nil {
		t.Fatal(err)
	}
	backupSQL(t, a, string(sql))
	backupSQL(t, a, "CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz DEFAULT now()); INSERT INTO schema_migrations(name) VALUES ('001_thinkflow.sql')")
	c := newPagesClient(t, a)
	target, source := uuid.NewString(), uuid.NewString()
	for _, id := range []string{target, source} {
		block := uuid.NewString()
		doc := editorNode{Type: "doc", Content: []editorNode{linkParagraph(block, linkText("旧版", "/p/"+target))}}
		backupSQL(t, a, `WITH p AS (INSERT INTO pages(id,title,owner_id,position)
            SELECT $1,'旧版',id,1 FROM users RETURNING id),
          v AS (INSERT INTO page_versions(page_id,version,doc) SELECT id,1,$2 FROM p)
          INSERT INTO blocks(id,page_id,ordinal,type,body) SELECT $3,id,1,'paragraph','旧版' FROM p`, id, doc, block)
	}
	t.Run("restore before migration", func(t *testing.T) {
		restored, client := restorePageFixture(t, a, target)
		if _, err := restored.reindex(t.Context()); err != nil {
			t.Fatal(err)
		}
		if got := client.links(t, target, "", 1); got.Items[0].PageID != source {
			t.Fatal(got)
		}
	})
	ctx := t.Context()
	if err := a.migrate(ctx); err != nil {
		t.Fatal(err)
	}
	pending := func() {
		t.Helper()
		got := parsePageResult[linkResult](t, c.call(t, "GET", "pages/"+target+"/backlinks", nil, 200))
		if got.Ready || got.Items == nil || len(got.Items) != 0 || got.HasMore {
			t.Fatal(got)
		}
	}
	pending()
	other := newPagesClient(t, a)
	other.links(t, other.create(t, "独立账号", nil), "", 0)
	// Simulate an interrupted write. Neither the failed page nor a partial
	// index may be advertised as complete. Retrying must be safe.
	backupSQL(t, a, "ALTER TABLE page_links ADD CONSTRAINT test_stop CHECK (false)")
	if err := a.backfillPageLinks(ctx); err == nil {
		t.Fatal("expected backfill to fail")
	}
	pending()
	backupSQL(t, a, "ALTER TABLE page_links DROP CONSTRAINT test_stop")
	if err := a.backfillPageLinks(ctx); err != nil {
		t.Fatal(err)
	}
	if got := c.links(t, target, "", 1); got.Items[0].PageID != source {
		t.Fatal(got)
	}
	// An older binary can still write a newer head without touching links.
	backupSQL(t, a, `WITH v AS (INSERT INTO page_versions(page_id,version,doc)
        VALUES ($1,2,$2)) UPDATE pages SET head_version=2 WHERE id=$1`, source, editorNode{Type: "doc", Content: []editorNode{linkParagraph(uuid.NewString())}})
	pending()
	if err := a.backfillPageLinks(ctx); err != nil {
		t.Fatal(err)
	}
	c.links(t, target, "", 0)
}
