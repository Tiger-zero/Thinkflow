package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/google/uuid"
)

func TestSharedShell(t *testing.T) {
	web := fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("<title>Thinkflow</title>")}}
	mux := new(App).routes(web)
	for _, id := range []string{uuid.NewString(), uuid.NewString() + "/", "invalid"} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", "/s/"+id, nil))
		if id == "invalid" {
			if w.Code != 404 {
				t.Fatalf("invalid share path: %d", w.Code)
			}
			continue
		}
		if w.Code != 200 || !strings.Contains(w.Body.String(), "Thinkflow") ||
			w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Referrer-Policy") != "no-referrer" ||
			w.Header().Get("X-Frame-Options") != "DENY" {
			t.Fatalf("share shell: %d %v", w.Code, w.Header())
		}
	}
}

func TestReaderAccounts(t *testing.T) {
	a := testApp(t)
	admin, writer := shareUser(t, a), shareUser(t, a)
	const newReader = "sharing/readers"
	request := admin.scoped(M{"username": "读者甲"})
	admin.call(t, "POST", newReader, request, 403)
	admin.enable(t, true)
	writer.enable(t, true)
	writer.call(t, "POST", newReader, writer.scoped(M{"username": request["username"]}), 403)
	admin.call(t, "POST", newReader, admin.scoped(M{"username": writer.Username}), 409)
	writer.call(t, "GET", "pages", nil, 200)
	admin.call(t, "POST", newReader, M{"username": request["username"]}, 400)
	for _, field := range []string{"baseUserId", "baseInstanceId"} {
		bad := admin.scoped(M{"username": request["username"]})
		bad[field] = uuid.NewString()
		admin.call(t, "POST", newReader, bad, 409)
	}
	for _, name := range []string{"", " 读者", "控制\n字符", strings.Repeat("长", 101)} {
		admin.call(t, "POST", newReader, admin.scoped(M{"username": name}), 400)
	}
	response := admin.request("POST", newReader, request)
	if response.Code != 201 || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("reader creation: %d", response.Code)
	}
	login := parsePageResult[M](t, response.Body.Bytes())
	password, _ := login["password"].(string)
	if login["username"] != request["username"] || len(password) < 24 || len(login) != 2 {
		t.Fatal("invalid reader credentials")
	}
	admin.call(t, "POST", newReader, request, 409)
	var hash string
	if err := a.db.QueryRow(t.Context(), "SELECT password_hash FROM users WHERE username=$1 AND is_reader", login["username"]).Scan(&hash); err != nil || !strings.HasPrefix(hash, passwordPrefix) {
		t.Fatal("reader password was not stored using the site's password policy")
	}
	reader := pagesClient{cookie: &http.Cookie{Name: sessionName}, mux: admin.mux}
	inactive := reader.call(t, "POST", "login", login, 401) // No grant yet.
	page := admin.create(t, "仅此页", nil)
	request["hours"] = 24
	share := parsePageResult[M](t, admin.call(t, "POST", "pages/"+page+"/shares", request, 201))
	shared := "shared/" + share["id"].(string)
	reader.call(t, "GET", shared, nil, 401)
	wrong := reader.call(t, "POST", "login", M{"username": login["username"], "password": uuid.NewString()}, 401)
	if string(inactive) != string(wrong) {
		t.Fatal("login disclosed reader grant state")
	}
	session := reader.request("POST", "login", login)
	if session.Code != 200 || len(session.Result().Cookies()) != 1 {
		t.Fatalf("reader login: %d", session.Code)
	}
	reader.cookie = session.Result().Cookies()[0]
	for _, body := range [][]byte{session.Body.Bytes(), reader.call(t, "GET", "me", nil, 200)} {
		result := parsePageResult[M](t, body)
		if result["reader"] != true || result["username"] != login["username"] || len(result) != 3 {
			t.Fatal("reader session missing role or unexpected login data")
		}
	}
	reader.call(t, "GET", shared, nil, 200)
	reader.call(t, "HEAD", shared, nil, 200)
	asset := uuid.NewString()
	reader.call(t, "GET", shared+"/assets/"+asset, nil, 404)
	p := "pages/" + page
	for _, endpoint := range []string{
		"GET pages", "POST pages", "GET page-settings", "PUT timezone", "POST pages/today", "GET assets/images", "GET " + p + "/graph", "GET " + p + "/share", "PUT " + p + "/share", "POST capture", "POST export/tree",
		"GET " + p, "PATCH " + p, "DELETE " + p, "POST " + p + "/restore", "PUT " + p + "/content",
		"GET " + p + "/history", "GET " + p + "/history/1", "PATCH " + p + "/history/1",
		"POST " + p + "/history/1/restore", "GET " + p + "/backlinks", "GET search",
		"POST assets", "GET assets/" + asset, "HEAD assets/" + asset,
		"GET retention", "PUT retention", "POST retention/preview", "POST retention/run",
		"GET backups", "GET backups/status", "POST backups", "PUT backups", "POST backups/x/verify",
		"GET sharing", "PUT sharing", "POST " + newReader, "POST " + p + "/shares", "DELETE sharing/" + share["id"].(string),
	} {
		method, path, _ := strings.Cut(endpoint, " ")
		reader.call(t, method, path, nil, 403)
	}
	admin.call(t, "DELETE", "sharing/"+share["id"].(string), admin.scoped(M{}), 204)
	reader.call(t, "GET", shared, nil, 404)
	reader.call(t, "HEAD", shared, nil, 404)
	reader.call(t, "POST", "logout", nil, 204)
	reader.call(t, "GET", "me", nil, 401)
	reader.call(t, "POST", "login", login, 401)
}
