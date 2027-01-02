// Command check-compose validates the public template without starting containers.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
)

const source = "compose.yaml"

type object = map[string]any

var images = map[string]string{"app": "tiger2896/new_level:latest", "postgres": "tiger2896/new_level:postgres-18.7", "collaboration": "tiger2896/new_level:collaboration"}
var mounts = map[string]map[string]string{
	"app":           {"/data/assets": "app/assets", "/backups": "app/backups"},
	"postgres":      {"/var/lib/postgresql": "pgdata"},
	"collaboration": {},
}
var envs = map[string]object{
	"app":           {"DB_NAME": "thinkflow", "DB_USER": "thinkflow_app", "DB_PASSWORD": "", "COLLAB_SECRET": "", "COLLAB_URL": "http://collaboration:1234", "THINKFLOW_TEMPLATE_COPY_V1": "0", "PUID": "1000", "PGID": "1000"},
	"postgres":      {"DB_NAME": "thinkflow", "DB_USER": "thinkflow_app", "DB_PASSWORD": "", "POSTGRES_PASSWORD": ""},
	"collaboration": {"COLLAB_SECRET": ""},
}

func main() {
	root, err := os.Getwd()
	if err == nil {
		err = check(root)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, source, err)
		os.Exit(1)
	}
	fmt.Println("PASS Thinkflow 三容器单文件部署、数据库与协作密钥隔离、NAS 目录与账号映射")
}

func child(m object, path ...string) object {
	for _, key := range path {
		m, _ = m[key].(object)
	}
	return m
}

func keys(m object, expected ...string) bool {
	if len(m) != len(expected) {
		return false
	}
	for _, key := range expected {
		if _, ok := m[key]; !ok {
			return false
		}
	}
	return true
}

func render(root string, identity map[string]string) (object, error) {
	cmd := exec.Command("docker", "compose", "--env-file", os.DevNull, "-p", "thinkflow", "-f", source, "config", "--format", "json")
	cmd.Dir = root
	// Exclude implicit environment files, and catch templates that accidentally
	// interpolate host credentials rather than use the explicit private fields.
	cmd.Env = slices.DeleteFunc(cmd.Environ(), func(entry string) bool {
		key, _, _ := strings.Cut(entry, "=")
		return key == "PUID" || key == "PGID" || strings.HasPrefix(key, "COMPOSE_")
	})
	for _, key := range []string{"DB_NAME", "DB_USER", "DB_PASSWORD", "POSTGRES_PASSWORD", "COLLAB_SECRET", "COLLAB_URL", "THINKFLOW_TEMPLATE_COPY_V1"} {
		cmd.Env = append(cmd.Env, key+"=ignore_host_value")
	}
	for k, v := range identity {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("docker compose config: %w", err)
	}
	var cfg object
	if err := json.Unmarshal(out, &cfg); err != nil {
		return nil, errors.New("invalid docker compose config JSON")
	}
	return cfg, nil
}

func check(root string) error {
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if filepath.Dir(path) == root && d.IsDir() && !slices.Contains([]string{"deploy", "nas", "collaboration", "docs"}, d.Name()) {
			return filepath.SkipDir
		}
		if strings.Contains(d.Name(), "compose") && (filepath.Ext(path) == ".yaml" || filepath.Ext(path) == ".yml") && path != filepath.Join(root, source) {
			return errors.New("expected one deployment template")
		}
		return nil
	})
	if err != nil {
		return err
	}
	cfg, err := render(root, nil)
	if err != nil {
		return err
	}
	if err = validate(root, cfg); err != nil {
		return err
	}
	identity := map[string]string{"PUID": "1026", "PGID": "100"}
	custom, err := render(root, identity)
	if err != nil {
		return err
	}
	env := child(cfg, "services", "app", "environment")
	for k, v := range identity {
		env[k] = v
	}
	if !reflect.DeepEqual(custom, cfg) {
		return errors.New("ignored NAS identity override or unexpected changes")
	}
	return nil
}

func validMounts(service object, name, root string) bool {
	expected := maps.Clone(mounts[name])
	volumes, _ := service["volumes"].([]any)
	for _, entry := range volumes {
		v, _ := entry.(object)
		target, _ := v["target"].(string)
		src, ok := expected[target]
		if !ok || v["read_only"] == true || v["type"] != "bind" || child(v, "bind")["create_host_path"] != true || v["source"] != filepath.Join(root, "data", src) {
			return false
		}
		delete(expected, target)
	}
	return len(expected) == 0
}

func validate(root string, cfg object) error {
	services := child(cfg, "services")
	if !keys(services, "app", "postgres", "collaboration") {
		return errors.New("unexpected services")
	}
	app := child(services, "app")
	ports, _ := app["ports"].([]any)
	if len(ports) != 1 {
		return errors.New("expected TCP 8923:8080")
	}
	port, _ := ports[0].(object)
	if port["published"] != "8923" || port["target"] != float64(8080) || port["protocol"] != "tcp" {
		return errors.New("expected TCP 8923:8080")
	}
	for name, desc := range map[string]string{"postgres": "database", "collaboration": "collaboration service"} {
		if published, _ := child(services, name)["ports"].([]any); len(published) > 0 {
			return fmt.Errorf("%s must not publish ports", name)
		}
		if child(app, "depends_on", name)["condition"] != "service_healthy" {
			return fmt.Errorf("app must wait for a healthy %s", desc)
		}
	}
	if len(child(cfg, "volumes")) != 0 {
		return errors.New("local data must not depend on named volumes")
	}
	for _, name := range []string{"app", "postgres", "collaboration"} {
		svc := child(services, name)
		if !keys(child(cfg, "networks"), "default") || !keys(child(svc, "networks"), "default") {
			return errors.New("all services must use the default network")
		}
		if _, build := svc["build"]; build || svc["image"] != images[name] {
			return fmt.Errorf("incorrect %s image", name)
		}
		if svc["pull_policy"] != "always" {
			return fmt.Errorf("unexpected %s pull_policy", name)
		}
		if svc["restart"] != "unless-stopped" {
			return fmt.Errorf("unexpected %s restart policy", name)
		}
		if svc["command"] != nil || svc["entrypoint"] != nil || svc["healthcheck"] != nil {
			return fmt.Errorf("%s must use image defaults", name)
		}
		if !validMounts(svc, name, root) {
			return fmt.Errorf("incorrect %s mounts or permissions", name)
		}
		env := child(svc, "environment")
		if name == "app" && (env["PUID"] != "1000" || env["PGID"] != "1000") {
			return errors.New("invalid NAS identity defaults")
		}
		if !reflect.DeepEqual(env, envs[name]) {
			return fmt.Errorf("incorrect %s environment", name)
		}
	}
	// Go must be PID 1 so no root init survives the privilege drop.
	if _, hasInit := app["init"]; hasInit || app["user"] != "0:0" {
		return errors.New("invalid Go bootstrap process")
	}
	for _, name := range []string{"app", "collaboration"} {
		svc := child(services, name)
		caps, _ := svc["cap_add"].([]any)
		allowed := object{}
		for _, cap := range caps {
			k, _ := cap.(string)
			allowed[k] = true
		}
		if !reflect.DeepEqual(svc["cap_drop"], []any{"ALL"}) || !reflect.DeepEqual(svc["security_opt"], []any{"no-new-privileges:true"}) ||
			(name == "app" && !keys(allowed, "CHOWN", "SETGID", "SETUID")) || (name == "collaboration" && len(caps) > 0) {
			return fmt.Errorf("invalid %s bootstrap privileges", name)
		}
	}
	return nil
}
