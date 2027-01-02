// Command check-compose validates rendered deployments without starting containers.
package main

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
)

const (
	source    = "compose.yaml"
	offline   = "deploy/docker-compose.yml"
	nas       = "nas/docker-compose.yml"
	local     = "nas/local/docker-compose.yml"
	cacheFile = "deploy/compose.cache.yaml"
)

// Unique synthetic inputs catch literal passwords and accidental reuse.
var appDBEnv = map[string]string{
	"DB_NAME": "check_database", "DB_USER": "check_owner", "DB_PASSWORD": "@:/#" + rand.Text(),
}
var postgresEnv = maps.Clone(appDBEnv)

func init() {
	postgresEnv["POSTGRES_PASSWORD"] = rand.Text()
}

func main() {
	root, err := os.Getwd()
	if err == nil {
		err = check(root)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println("PASS 源码、离线包、NAS 命名卷与本地目录四种 Compose 部署及各自的 Redis 配置")
}

// Keep the entire JSON tree for comparisons, including unrecognized fields.
type object = map[string]any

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

func render(root, file string, cache bool, identity, database map[string]string) (object, error) {
	args := []string{"compose", "--env-file", os.DevNull, "-p", "thinkflow", "-f", file}
	if cache {
		args = append(args, "-f", cacheFile)
	}
	cmd := exec.Command("docker", append(args, "config", "--format", "json")...)
	cmd.Dir = root
	// --env-file disables implicit .env loading, but exported values still win.
	cmd.Env = slices.DeleteFunc(cmd.Environ(), func(entry string) bool {
		key, _, _ := strings.Cut(entry, "=")
		_, db := postgresEnv[key]
		return db || key == "PUID" || key == "PGID" || strings.HasPrefix(key, "COMPOSE_")
	})
	if database == nil {
		database = postgresEnv
	}
	for _, values := range []map[string]string{database, identity} {
		for key, value := range values {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	out, err := cmd.Output()
	if err != nil {
		// Capture stderr for tests without logging interpolated values.
		return nil, fmt.Errorf("docker compose config (cache=%t): %w", cache, err)
	}
	var config object
	if err := json.Unmarshal(out, &config); err != nil {
		return nil, errors.New("invalid docker compose config JSON")
	}
	return config, nil
}

func check(root string) error {
	// Render independently, then validate in a stable order against the source.
	type deployment struct {
		file         string
		base, cached object
		err          error
	}
	files := []deployment{{file: source}, {file: offline}, {file: nas}, {file: local}}
	var wg sync.WaitGroup
	for i := range files {
		d := &files[i]
		wg.Go(func() {
			d.base, d.err = render(root, d.file, false, nil, nil)
			if d.err == nil {
				d.cached, d.err = render(root, d.file, true, nil, nil)
			}
		})
	}
	wg.Wait()
	for _, d := range files {
		err := d.err
		if err == nil {
			err = validate(root, d.file, d.base, d.cached, files[0].base)
		}
		if err != nil {
			return fmt.Errorf("%s — %w", d.file, err)
		}
	}
	return nil
}

func privateService(service object) bool {
	ports, _ := service["ports"].([]any)
	return len(ports) == 0 && keys(child(service, "networks"), "storage")
}

func validate(root, file string, base, cached, reference object) error {
	services := child(base, "services")
	if !keys(services, "app", "postgres") {
		return errors.New("unexpected services")
	}
	app, db := child(services, "app"), child(services, "postgres")
	ports, _ := app["ports"].([]any)
	if len(ports) != 1 {
		return errors.New("expected TCP 8923:8080")
	}
	port, _ := ports[0].(object)
	if port["published"] != "8923" || port["target"] != float64(8080) || port["protocol"] != "tcp" {
		return errors.New("expected TCP 8923:8080")
	}
	if published, _ := db["ports"].([]any); len(published) > 0 {
		return errors.New("postgres must not publish ports")
	}
	if child(app, "depends_on", "postgres")["condition"] != "service_healthy" {
		return errors.New("app must wait for a healthy database")
	}
	if child(base, "networks", "storage")["internal"] != true || !keys(child(db, "networks"), "storage") {
		return errors.New("postgres requires the internal storage network")
	}

	// Validate each override before removing the permitted differences.
	if file == local {
		for i, defaults := range []object{base, cached} {
			custom, err := render(root, file, i == 1, map[string]string{"PUID": "1026", "PGID": "100"}, nil)
			if err != nil {
				return err
			}
			env := child(custom, "services", "app", "environment")
			if env["PUID"] != "1026" || env["PGID"] != "100" {
				return errors.New("ignored NAS identity override")
			}
			env["PUID"], env["PGID"] = "1000", "1000"
			if !reflect.DeepEqual(defaults, custom) {
				return errors.New("invalid NAS identity defaults or unexpected changes")
			}
		}
	}
	overlay := child(cached, "services")
	redis := child(overlay, "redis")
	if redis["image"] != "redis:7-alpine" || !privateService(redis) {
		return errors.New("invalid Redis image or network")
	}
	delete(overlay, "redis")
	env := child(overlay, "app", "environment")
	if env["REDIS_URL"] != "redis://redis:6379" {
		return errors.New("invalid Redis environment")
	}
	delete(env, "REDIS_URL")
	if !reflect.DeepEqual(base, cached) {
		return errors.New("cache overlay changed the base deployment")
	}

	if file == local {
		if err := normalizeLocal(root, base, reference); err != nil {
			return err
		}
	}
	if !keys(child(base, "volumes"), "assets", "backups", "pgdata") {
		return errors.New("unexpected named volumes")
	}
	for _, name := range []string{"app", "postgres"} {
		if err := normalizeService(root, file, name, child(services, name)); err != nil {
			return err
		}
	}
	if file != source && !reflect.DeepEqual(base, reference) {
		return errors.New("runtime configuration differs from compose.yaml")
	}
	return nil
}

func validMounts(service object, name, data string) bool {
	expected := map[string]string{"/data/assets": "assets", "/backups": "backups"}
	if name == "postgres" {
		expected = map[string]string{"/var/lib/postgresql": "pgdata"}
	}
	volumes, _ := service["volumes"].([]any)
	for _, entry := range volumes {
		v, _ := entry.(object)
		target, _ := v["target"].(string)
		src, ok := expected[target]
		if !ok || v["read_only"] == true {
			return false
		}
		delete(expected, target)
		if data == "" {
			if v["type"] != "volume" || v["source"] != src {
				return false
			}
		} else {
			if name == "app" {
				src = filepath.Join("app", src)
			}
			if v["type"] != "bind" || child(v, "bind")["create_host_path"] != true || v["source"] != filepath.Join(data, src) {
				return false
			}
		}
	}
	return len(expected) == 0
}

func normalizeLocal(root string, config, reference object) error {
	if len(child(config, "volumes")) != 0 {
		return errors.New("local data must not depend on named volumes")
	}
	services, ref := child(config, "services"), child(reference, "services")
	data := filepath.Join(root, filepath.Dir(local), "data")
	for _, name := range []string{"app", "postgres"} {
		service := child(services, name)
		if !validMounts(service, name, data) {
			return fmt.Errorf("incorrect %s mounts or permissions", name)
		}
		service["volumes"] = child(ref, name)["volumes"]
	}
	config["volumes"] = reference["volumes"]

	// Go must be PID 1 so no root init survives the privilege drop.
	app := child(services, "app")
	env := child(app, "environment")
	if env["PUID"] != "1000" || env["PGID"] != "1000" {
		return errors.New("invalid NAS identity defaults")
	}
	delete(env, "PUID")
	delete(env, "PGID")
	if _, hasInit := app["init"]; hasInit || app["user"] != "0:0" {
		return errors.New("invalid Go bootstrap process")
	}
	caps, _ := app["cap_add"].([]any)
	allowed := object{}
	for _, cap := range caps {
		name, _ := cap.(string)
		allowed[name] = true
	}
	if !reflect.DeepEqual(app["cap_drop"], []any{"ALL"}) || !keys(allowed, "CHOWN", "SETGID", "SETUID") ||
		!reflect.DeepEqual(app["security_opt"], []any{"no-new-privileges:true"}) {
		return errors.New("invalid bootstrap privileges")
	}
	for _, key := range []string{"user", "cap_drop", "cap_add", "security_opt"} {
		delete(app, key)
	}
	app["init"] = child(ref, "app")["init"]
	return nil
}

var images = map[string]map[string]string{
	offline: {"app": "localhost/thinkflow:local", "postgres": "localhost/thinkflow:postgres-18.7"},
	nas:     {"app": "tiger2896/new_level:latest", "postgres": "tiger2896/new_level:postgres-18.7"},
}

func normalizeService(root, file, name string, service object) error {
	expected, context := appDBEnv, root
	if name == "postgres" {
		expected, context = postgresEnv, filepath.Join(root, "deploy/postgres")
	}
	env := child(service, "environment")
	if !maps.EqualFunc(env, expected, func(got any, want string) bool { return got == want }) {
		return fmt.Errorf("incorrect %s database environment", name)
	}
	if service["command"] != nil || service["entrypoint"] != nil || service["healthcheck"] != nil {
		return fmt.Errorf("%s must use image defaults", name)
	}
	if !validMounts(service, name, "") {
		return fmt.Errorf("incorrect %s mounts or permissions", name)
	}
	var policy any
	if file == local {
		file = nas
	}
	if file == nas {
		policy = "always"
	}
	if service["pull_policy"] != policy {
		return fmt.Errorf("unexpected %s pull_policy", name)
	}
	delete(service, "pull_policy")
	if file == source {
		if _, exists := service["image"]; exists || child(service, "build")["context"] != context {
			return fmt.Errorf("incorrect %s build context", name)
		}
		delete(service, "build")
	} else {
		if _, exists := service["build"]; exists || service["image"] != images[file][name] {
			return fmt.Errorf("incorrect %s image", name)
		}
		delete(service, "image")
	}
	return nil
}
