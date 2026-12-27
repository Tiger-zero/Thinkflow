package server

import "net/http"

// Preconditions only. Ownership always comes from the authenticated cookie.
type requestScope struct {
	BaseInstanceID string `json:"baseInstanceId"`
	BaseUserID     string `json:"baseUserId"`
}

// Legacy requests may omit the header. An explicit scope, including an
// empty or duplicated one, always has to match the authenticated session.
func checkWorkspace(r *http.Request, db DBTX) error {
	return requestScope{}.verify(r, db)
}

func (s requestScope) verify(r *http.Request, db DBTX) error {
	expected := r.Header.Values("X-Thinkflow-Workspace")
	// Work tabs opened before upgrade use separate asset headers. Check
	// every precondition, even when a new header is present too.
	users := r.Header.Values("X-Thinkflow-User")
	instances := r.Header.Values("X-Thinkflow-Instance")
	if len(expected)+len(users)+len(instances) == 0 && s == (requestScope{}) {
		return nil
	}
	var instance string
	if err := db.QueryRow(r.Context(), "SELECT instance_id FROM backup_settings FOR SHARE").Scan(&instance); err != nil {
		return err
	}
	owner := ownerID(r)
	matches := func(values []string, want string) bool {
		return len(values) == 0 || (len(values) == 1 && values[0] == want)
	}
	if !matches(expected, owner+"/"+instance) || !matches(users, owner) || !matches(instances, instance) {
		return fail(http.StatusConflict, "账号或站点已改变，请在原工作区的目录中核实操作结果")
	}
	return s.check(owner, instance)
}

func (s requestScope) check(owner, instance string) error {
	if (s.BaseInstanceID != "" && s.BaseInstanceID != instance) || (s.BaseUserID != "" && s.BaseUserID != owner) {
		return fail(http.StatusConflict, "账号或站点已改变，请在原工作区的目录中核实操作结果")
	}
	return nil
}
