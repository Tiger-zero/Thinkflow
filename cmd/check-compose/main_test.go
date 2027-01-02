package main

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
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

	data, err := os.ReadFile(filepath.Join("..", "..", source))
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, source), data, 0600); err != nil {
		t.Fatal(err)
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
	for _, tc := range []struct{ name, old, replacement, want string }{
		{"public_app", "tiger2896/new_level:latest", "example/other:latest", "app image"},
		{"postgres_version", "postgres-18.7", "postgres-18.8", "postgres image"},
		{"local_database_volume_root", "./data/pgdata:/var/lib/postgresql", "./data/pgdata:/var/lib/postgresql/18/docker", "postgres mounts"},
		{"pull_policy", "pull_policy: always", "pull_policy: missing", "app pull_policy"},
		{"postgres_pull_policy", "postgres-18.7\n    pull_policy: always", "postgres-18.7", "postgres pull_policy"},
		{"app_port", "8923:8080", "8080:8080", "8923:8080"},
		{"exposed_database", "\n  postgres:", "\n  postgres:\n    ports: [\"5432:5432\"]", "postgres must not publish ports"},
		{"exposed_collaboration", "\n  collaboration:", "\n  collaboration:\n    ports: [\"1234:1234\"]", "collaboration must not publish ports"},
		{"no_shared_database_credentials", "    environment:\n      COLLAB_SECRET:", "    environment:\n      DB_PASSWORD: \"\"\n      COLLAB_SECRET:", "collaboration environment"},
		{"no_embedded_collaboration_secret", "COLLAB_SECRET: \"\"", "COLLAB_SECRET: \"unsafe\"", "app environment"},
		{"template_copy_is_opt_in", "THINKFLOW_TEMPLATE_COPY_V1: \"0\"", "THINKFLOW_TEMPLATE_COPY_V1: \"1\"", "app environment"},
		{"wait_for_collaboration", "collaboration: {condition: service_healthy}", "collaboration: {condition: service_started}", "healthy collaboration"},
		{"admin_password_isolated", "      PUID:", "      POSTGRES_PASSWORD: \"\"\n      PUID:", "app environment"},
		{"no_embedded_credentials", "POSTGRES_PASSWORD: \"\"", "POSTGRES_PASSWORD: \"unsafe\"", "postgres environment"},
		{"no_host_password", "DB_PASSWORD: \"\"", "DB_PASSWORD: \"${DB_PASSWORD}\"", "app environment"},
		{"default_network", "\n  postgres:", "\n  postgres:\n    network_mode: none", "default network"},
		{"wait_for_database", "service_healthy", "service_started", "healthy database"},
		{"local_database_path", "./data/pgdata:", "./data/assets:", "postgres mounts"},
		{"no_credential_mount", "    volumes:", "    volumes:\n      - ./data/db-auth:/run/doc-auth:ro", "app mounts"},
		{"local_services", "services:", "services:\n  prepare:\n    image: busybox", "unexpected services"},
		{"local_backup_path", "./data/app/backups:", "./data/app/assets:", "app mounts"},
		{"local_default_uid", "${PUID-1000}", "${PUID-0}", "NAS identity defaults"},
		{"local_default_gid", "${PGID-1000}", "${PGID-1001}", "NAS identity defaults"},
		{"local_literal_masks_export", "${PUID-1000}", "1000", "ignored NAS identity override"},
		{"local_bootstrap_is_pid_one", "    user: \"0:0\"", "    user: \"0:0\"\n    init: true", "bootstrap process"},
		{"local_bootstrap_image_command", "    user: \"0:0\"", "    user: \"0:0\"\n    command: [\"sh\"]", "image defaults"},
		{"local_bootstrap_capabilities", "[ALL]", "[NET_RAW]", "bootstrap privileges"},
		{"local_bootstrap_no_extra_capabilities", "CHOWN, SETGID", "DAC_OVERRIDE, CHOWN, SETGID", "bootstrap privileges"},
		{"local_no_privilege_escalation", "no-new-privileges:true", "no-new-privileges:false", "bootstrap privileges"},
		{"restart_policy", "restart: unless-stopped", "restart: always", "restart policy"},
		{"local_backup_read_only", "./data/app/backups:/backups", "./data/app/backups:/backups:ro", "app mounts"},
		{"collab_capabilities", "  collaboration:\n    image:", "  collaboration:\n    cap_add: [NET_ADMIN]\n    image:", "collaboration bootstrap privileges"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := composeFixture(t)
			path := filepath.Join(root, source)
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Contains(data, []byte(tc.old)) {
				t.Fatalf("missing fixture text %q in %s", tc.old, source)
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

func TestComposeUniqueTemplate(t *testing.T) {
	for _, path := range []string{"docker-compose.yml", "docs/examples/nas/compose.yaml", "deploy/compose.cache.yaml"} {
		root := composeFixture(t)
		p := filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, nil, 0600); err != nil {
			t.Fatal(err)
		}
		if err := check(root); err == nil || !strings.Contains(err.Error(), "one deployment template") {
			t.Fatalf("%s: %v", path, err)
		}
	}
}

func TestComposeInlineCredentials(t *testing.T) {
	requireCompose(t)
	root := composeFixture(t)
	path := filepath.Join(root, source)
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	values := object{"DB_NAME": "notes", "DB_USER": "writer", "DB_PASSWORD": "a@:/#?'% +", "POSTGRES_PASSWORD": "other:@#", "COLLAB_SECRET": rand.Text() + rand.Text()}
	for key, v := range values {
		old := envs["postgres"][key]
		if old == nil {
			old = envs["app"][key]
		}
		raw, _ := json.Marshal(old)
		next, _ := json.Marshal(v)
		b = bytes.ReplaceAll(b, []byte(key+": "+string(raw)), []byte(key+": "+string(next)))
	}
	if err = os.WriteFile(path, b, 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := render(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	for name, env := range envs {
		want := maps.Clone(env)
		for key, v := range values {
			if _, ok := env[key]; ok {
				want[key] = v
			}
		}
		if !reflect.DeepEqual(child(cfg, "services", name, "environment"), want) {
			t.Fatalf("changed private environment for %s", name)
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
			cfg, err := render(root, tc.identity)
			if err != nil {
				t.Fatal(err)
			}
			want := maps.Clone(envs["app"])
			for k, v := range tc.identity {
				want[k] = v
			}
			got := child(cfg, "services", "app", "environment")
			if !reflect.DeepEqual(got, want) {
				t.Error("unexpected app environment after NAS identity interpolation")
			}
		})
	}
}
