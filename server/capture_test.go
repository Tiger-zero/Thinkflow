package server

import (
	"github.com/google/uuid"
	"strings"
	"sync"
	"testing"
)

func TestCaptureAndChildRetry(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	a.registerShares(c.mux)
	parent := c.create(t, "归档", nil)
	create := M{"key": uuid.NewString(), "title": "会议记录", "parentId": parent}
	child := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", create, 201))
	replay := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", create, 200))
	if replay.ID != child.ID || replay.InstanceID != child.InstanceID {
		t.Fatal(replay)
	}
	create["title"] = "不同请求"
	c.call(t, "POST", "pages", create, 409)
	body := M{"page": child.ID, "instance": child.InstanceID, "key": uuid.NewString(), "kind": "task", "text": "核对备份"}
	other.call(t, "POST", "capture", body, 404)
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() {
			if r := c.request("POST", "capture", body); r.Code != 200 {
				t.Errorf("capture %d: %s", r.Code, r.Body.String())
			}
		})
	}
	wg.Wait()
	path := "pages/" + child.ID
	saved := parsePageResult[pageSnapshot](t, c.call(t, "GET", path, nil, 200))
	if saved.Version != 2 || strings.Count(string(saved.Doc), "核对备份") != 1 {
		t.Fatal(string(saved.Doc))
	}
	body["text"] = "更改目标"
	c.call(t, "POST", "capture", body, 409)
	body["key"] = uuid.NewString()
	body["instance"] = uuid.NewString()
	c.call(t, "POST", "capture", body, 409)
	body["instance"] = child.InstanceID
	c.call(t, "PUT", path+"/share", M{"mode": "read"}, 200)
	c.call(t, "POST", "capture", body, 409)
	if strings.Contains(string(c.call(t, "GET", path, nil, 200)), "更改目标") {
		t.Fatal("shared page changed")
	}
}

func TestNamedReadersExcludePrivateTargets(t *testing.T) {
	a := testApp(t)
	owner, reader := shareUser(t, a), shareUser(t, a)
	owner.enable(t, true)
	id := owner.create(t, "private", nil)
	grant := owner.grant(t, id, reader)
	target := "pages/" + id + "?private=1"
	note := M{"key": uuid.NewString(), "page": id, "instance": owner.instance, "kind": "text", "text": "private note"}
	check := func(want bool) {
		t.Helper()
		list := parsePageResult[[]M](t, owner.call(t, "GET", "capture", nil, 200))
		if len(list) != 1 || list[0]["id"] != id || list[0]["shared"] != want {
			t.Fatal("wrong private target flag")
		}
	}
	check(true)
	owner.call(t, "GET", target, nil, 404)
	owner.call(t, "POST", "capture", note, 409)
	if strings.Contains(string(reader.call(t, "GET", "shared/"+grant, nil, 200)), "private note") {
		t.Fatal("capture leaked into a grant")
	}
	owner.call(t, "DELETE", "sharing/"+grant, owner.scoped(M{}), 204)
	check(false)
	owner.call(t, "GET", target, nil, 200)
	owner.call(t, "POST", "capture", note, 200)
}
