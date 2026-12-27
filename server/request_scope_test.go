package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"
)

func TestAssetScopeAcrossUpgrade(t *testing.T) {
	a := testApp(t)
	c := shareUser(t, a)
	for _, tc := range []struct {
		name    string
		headers http.Header
		status  int
	}{
		{"main", nil, 200},
		{"work", http.Header{"X-Thinkflow-User": {c.ID}, "X-Thinkflow-Instance": {c.instance}}, 200},
		{"switched account", http.Header{"X-Thinkflow-User": {uuid.NewString()}}, 409},
		{"restored site", http.Header{"X-Thinkflow-Instance": {uuid.NewString()}}, 409},
		{"empty scope", http.Header{"X-Thinkflow-Workspace": {""}}, 409},
		{"duplicate scope", http.Header{"X-Thinkflow-User": {c.ID, c.ID}}, 409},
		{"conflicting scope", http.Header{"X-Thinkflow-Workspace": {c.ID + "/" + c.instance}, "X-Thinkflow-Instance": {uuid.NewString()}}, 409},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cases := map[string]string{"GET": "assets/images"}
			if tc.status == 409 {
				cases["HEAD"] = "assets/" + uuid.NewString()
				cases["POST"] = "assets"
			}
			for method, path := range cases {
				req := httptest.NewRequest(method, "/api/"+path, nil)
				for k, v := range tc.headers {
					req.Header[k] = v
				}
				req.AddCookie(c.cookie)
				w := httptest.NewRecorder()
				c.mux.ServeHTTP(w, req)
				if w.Code != tc.status {
					t.Fatalf("%s %s: got %d want %d", method, path, w.Code, tc.status)
				}
			}
		})
	}
}
