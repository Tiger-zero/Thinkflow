package main

import (
	"bytes"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func requireCompose(t *testing.T) {
	t.Helper()
	if err := exec.Command("docker", "compose", "version").Run(); err != nil {
		if os.Getenv("GITHUB_ACTIONS") == "true" {
			t.Fatalf("Docker Compose is required in GitHub Actions: %v", err)
		}
		t.Skipf("Docker Compose unavailable: %v", err)
	}
}

// Only copy templates. No project credentials, containers or volumes are needed.
func composeFixture(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{source, offline, nas, local, cacheFile} {
		data, err := os.ReadFile(filepath.Join("..", "..", file))
		if err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(root, file)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestCompose(t *testing.T) {
	requireCompose(t)
	t.Setenv("COMPOSE_FILE", "missing.yaml")
	t.Setenv("COMPOSE_PARALLEL_LIMIT", "invalid")
	if err := check(composeFixture(t)); err != nil {
		t.Fatal(err)
	}
}

func TestComposeRejectsDrift(t *testing.T) {
	requireCompose(t)
	for _, tc := range []struct{ name, file, old, replacement, want string }{
		{"public_app", nas, "tiger2896/new_level:latest", "example/other:latest", "app image"},
		{"postgres_version", nas, "postgres-18.7", "postgres-18.8", "postgres image"},
		{"database_volume_root", nas, "pgdata:/var/lib/postgresql", "pgdata:/var/lib/postgresql/data", "postgres mounts"},
		{"local_database_volume_root", local, "./data/pgdata:/var/lib/postgresql", "./data/pgdata:/var/lib/postgresql/18/docker", "postgres mounts"},
		{"pull_policy", nas, "pull_policy: always", "pull_policy: missing", "app pull_policy"},
		{"postgres_pull_policy", local, "postgres-18.7\n    pull_policy: always", "postgres-18.7", "postgres pull_policy"},
		{"app_port", nas, "8923:8080", "8080:8080", "8923:8080"},
		{"exposed_database", nas, "    networks: [storage]", "    networks: [storage]\n    ports: [\"5432:5432\"]", "postgres must not publish ports"},
		{"admin_password_isolated", local, "      PUID:", "      POSTGRES_PASSWORD: \"${POSTGRES_PASSWORD}\"\n      PUID:", "app database environment"},
		{"admin_password_independent", nas, "${POSTGRES_PASSWORD:", "${DB_PASSWORD:", "postgres database environment"},
		{"cache_isolation", cacheFile, "[storage]", "[web]", "Redis image or network"},
		{"offline_drift", offline, "init: true", "init: false", "differs from compose.yaml"},
		{"local_database_path", local, "./data/pgdata:", "./data/assets:", "postgres mounts"},
		{"no_credential_mount", local, "    volumes:", "    volumes:\n      - ./data/db-auth:/run/doc-auth:ro", "app mounts"},
		{"app_password_supplied", source, "${DB_PASSWORD:?请填写 DB_PASSWORD}", "fixed", "app database environment"},
		{"local_services", local, "services:", "services:\n  prepare:\n    image: busybox", "unexpected services"},
		{"local_backup_path", local, "./data/app/backups:", "./data/app/assets:", "app mounts"},
		{"local_default_uid", local, "${PUID-1000}", "${PUID-0}", "NAS identity defaults"},
		{"local_default_gid", local, "${PGID-1000}", "${PGID-1001}", "NAS identity defaults"},
		{"local_literal_masks_export", local, "${PUID-1000}", "1000", "ignored NAS identity override"},
		{"cache_cannot_change_identity", cacheFile, "      REDIS_URL:", "      PGID: \"0\"\n      REDIS_URL:", "cache overlay changed"},
		{"local_bootstrap_is_pid_one", local, "    user: \"0:0\"", "    user: \"0:0\"\n    init: true", "bootstrap process"},
		{"local_bootstrap_image_command", local, "    user: \"0:0\"", "    user: \"0:0\"\n    command: [\"sh\"]", "image defaults"},
		{"local_bootstrap_capabilities", local, "[ALL]", "[NET_RAW]", "bootstrap privileges"},
		{"local_bootstrap_no_extra_capabilities", local, "CHOWN, SETGID", "DAC_OVERRIDE, CHOWN, SETGID", "bootstrap privileges"},
		{"local_no_privilege_escalation", local, "no-new-privileges:true", "no-new-privileges:false", "bootstrap privileges"},
		{"restart_policy", offline, "restart: unless-stopped", "restart: always", "differs from compose.yaml"},
		{"local_backup_read_only", local, "./data/app/backups:/backups", "./data/app/backups:/backups:ro", "app mounts"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := composeFixture(t)
			path := filepath.Join(root, tc.file)
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Contains(data, []byte(tc.old)) {
				t.Fatalf("missing fixture text %q in %s", tc.old, tc.file)
			}
			if err := os.WriteFile(path, bytes.Replace(data, []byte(tc.old), []byte(tc.replacement), 1), 0600); err != nil {
				t.Fatal(err)
			}
			if err := check(root); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, err)
			}
		})
	}
}

func TestComposeDatabaseSettingsRequired(t *testing.T) {
	requireCompose(t)
	root := composeFixture(t)
	// Neither exported variables nor implicit .env files may mask missing inputs.
	keys := []string{"DB_NAME", "DB_USER", "DB_PASSWORD", "POSTGRES_PASSWORD"}
	var env strings.Builder
	for _, key := range keys {
		t.Setenv(key, "ignore")
		env.WriteString(key + "=ignore\n")
	}
	for _, file := range []string{source, offline, nas, local} {
		if err := os.WriteFile(filepath.Join(root, filepath.Dir(file), ".env"), []byte(env.String()), 0600); err != nil {
			t.Fatal(err)
		}
		for _, key := range keys {
			for _, mode := range []string{"missing", "empty"} {
				t.Run(file+"/"+key+"/"+mode, func(t *testing.T) {
					settings := maps.Clone(postgresEnv)
					if mode == "missing" {
						delete(settings, key)
					} else {
						settings[key] = ""
					}
					_, err := render(root, file, false, nil, settings)
					var exit *exec.ExitError
					if !errors.As(err, &exit) || !bytes.Contains(exit.Stderr, []byte(key)) {
						t.Fatalf("expected Compose to reject %s %s, got %v", mode, key, err)
					}
				})
			}
		}
	}
}

func TestComposeIdentityInterpolation(t *testing.T) {
	requireCompose(t)
	root := composeFixture(t)
	t.Setenv("PUID", "6001")
	t.Setenv("PGID", "6002")
	for _, tc := range []struct {
		name     string
		identity map[string]string
	}{
		{"defaults", nil},
		{"uid_only", map[string]string{"PUID": "1111"}},
		{"gid_only", map[string]string{"PGID": "2222"}},
		{"empty", map[string]string{"PUID": "", "PGID": ""}},
		{"both", map[string]string{"PUID": "501", "PGID": "20"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg, err := render(root, local, false, tc.identity, nil)
			if err != nil {
				t.Fatal(err)
			}
			want := map[string]any{"PUID": "1000", "PGID": "1000"}
			for k, v := range appDBEnv {
				want[k] = v
			}
			for k, v := range tc.identity {
				want[k] = v
			}
			got := child(child(child(cfg, "services"), "app"), "environment")
			if !reflect.DeepEqual(got, want) {
				t.Error("unexpected app environment after NAS identity interpolation")
			}
		})
	}
}
