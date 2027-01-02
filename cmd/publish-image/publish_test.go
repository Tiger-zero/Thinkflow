package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const (
	testImage = "example/app"
	oldSHA    = "1111111111111111111111111111111111111111"
	newSHA    = "2222222222222222222222222222222222222222"
)

// Keep Git and registry state across retries, but route every command through
// memory. Index pushes can succeed even when the build command returns an error.
type fakeRemote struct {
	head, failAt       string
	git, refs          map[string]string
	manifests, configs map[string]string
	reads              map[string]int
	builds             [][]string
	reuse              map[string]bool
	versions           map[string]string
}

func newFakeRemote() *fakeRemote {
	return &fakeRemote{
		head: oldSHA, reuse: map[string]bool{}, versions: map[string]string{}, git: map[string]string{}, refs: map[string]string{},
		manifests: map[string]string{}, configs: map[string]string{}, reads: map[string]int{},
	}
}

func (f *fakeRemote) output(args ...string) (string, error) {
	if len(args) > 4 && args[0] == "python3" && args[2] == "scripts.image_inputs" {
		if args[3] == "base" {
			return f.versions[args[4]], nil
		}
		if f.reuse[args[4]] && f.versions[args[4]] == args[6] {
			return "yes", nil
		}
		return "no", nil
	}
	if args[0] == "docker" && args[1] == "compose" {
		return commands{}.output(args...)
	}
	switch strings.Join(args, " ") {
	case "git rev-parse HEAD":
		return f.head, nil
	case "git rev-list " + f.head:
		if f.head == newSHA {
			return newSHA + "\n" + oldSHA, nil
		}
		return f.head, nil
	case "git ls-remote --tags origin":
		var refs []string
		for version, sha := range f.git {
			refs = append(refs, sha+"\trefs/tags/v"+version)
		}
		return strings.Join(refs, "\n"), nil
	case "crane ls " + testImage:
		return strings.Join(slices.Sorted(maps.Keys(f.refs)), "\n"), nil
	}
	if len(args) == 3 && args[0] == "crane" {
		digest := strings.TrimPrefix(args[2], testImage+"@")
		switch args[1] {
		case "digest":
			if d := f.refs[strings.TrimPrefix(args[2], testImage+":")]; d != "" {
				return d, nil
			}
			return "", &exec.ExitError{Stderr: []byte("MANIFEST_UNKNOWN")}
		case "manifest":
			return f.manifests[digest], nil
		case "config":
			f.reads[digest]++
			return f.configs[digest], nil
		}
	}
	return "", fmt.Errorf("unexpected read %q", args)
}

func (f *fakeRemote) interrupt(step string) error {
	if f.failAt != "" && f.failAt == step {
		f.failAt = ""
		return fmt.Errorf("interrupted at %s", step)
	}
	return nil
}

func (f *fakeRemote) run(args ...string) error {
	switch {
	case len(args) == 4 && slices.Equal(args[:3], []string{"git", "push", "origin"}):
		if err := f.interrupt("git"); err != nil {
			return err
		}
		sha, version, ok := strings.Cut(args[3], ":refs/tags/v")
		if !ok || f.git[version] != "" {
			return fmt.Errorf("invalid or duplicate Git tag %q", args)
		}
		f.git[version] = sha
	case len(args) == 4 && args[0] == "crane" && args[1] == "tag":
		if err := f.interrupt(args[3]); err != nil {
			return err
		}
		digest := strings.TrimPrefix(args[2], testImage+"@")
		if f.manifests[digest] == "" {
			return fmt.Errorf("unknown image %q", args[2])
		}
		f.refs[args[3]] = digest
	case len(args) == 10 && args[0] == "python3" && args[2] == "scripts.verified_oci":
		dir := args[8]
		if err := os.Mkdir(dir, 0700); err != nil {
			return err
		}
		var digests, labels map[string]string
		if err := json.Unmarshal([]byte(args[7]), &digests); err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(args[9]), &labels); err != nil {
			return err
		}
		if labels[bundleKey] == "" || labels[prefix+"revision"] != args[5] || labels[prefix+"version"] != args[6] {
			return fmt.Errorf("missing labels")
		}
		var children []string
		for _, arch := range []string{"amd64", "arm64"} {
			digest := digests[arch]
			if digest != nativeDigest(args[4], args[5], arch) {
				return fmt.Errorf("wrong tested digest")
			}
			children = append(children, fmt.Sprintf(`{"platform":{"os":"linux","architecture":%q},"digest":%q}`, arch, digest))
			f.configs[digest] = fmt.Sprintf(`{"os":"linux","architecture":%q,"config":{"Labels":%s}}`, arch, args[9])
		}
		data := fmt.Sprintf(`{"annotations":%s,"manifests":[%s]}`, args[9], strings.Join(children, ","))
		return os.WriteFile(filepath.Join(dir, "index.json"), []byte(data), 0600)
	case len(args) == 5 && slices.Equal(args[:3], []string{"crane", "push", "--index"}):
		tag := strings.TrimPrefix(args[4], testImage+":")
		if f.refs[tag] != "" {
			return fmt.Errorf("attempted overwrite")
		}
		b, err := os.ReadFile(filepath.Join(args[3], "index.json"))
		if err != nil {
			return err
		}
		digest := fmt.Sprintf("sha256:%x", sha256.Sum256(b))
		f.builds = append(f.builds, args)
		f.manifests[digest] = string(b)
		f.refs[tag] = digest
		return f.interrupt(tag)
	default:
		return fmt.Errorf("unexpected write %q", args)
	}
	return nil
}

func (f *fakeRemote) index(tag, version, sha string) string {
	n := 3 * (len(f.manifests) + 1)
	digest := fmt.Sprintf("sha256:%064x", n)
	labels := fmt.Sprintf(`{"org.opencontainers.image.version":%q,"org.opencontainers.image.revision":%q}`, version, sha)
	var children []string
	for i, arch := range []string{"amd64", "arm64"} {
		child := fmt.Sprintf("sha256:%064x", n+i+1)
		children = append(children, fmt.Sprintf(`{"platform":{"os":"linux","architecture":%q},"digest":%q}`, arch, child))
		f.configs[child] = fmt.Sprintf(`{"os":"linux","architecture":%q,"config":{"Labels":%s}}`, arch, labels)
	}
	f.manifests[digest] = fmt.Sprintf(`{"annotations":%s,"manifests":[%s]}`, labels, strings.Join(children, ","))
	f.refs[tag] = digest
	return digest
}

func nativeDigest(service, sha, arch string) string {
	return fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(service+sha+arch)))
}

func writeReceipt(t *testing.T, root, group string, rc receipt) {
	t.Helper()
	d := filepath.Join(root, group)
	if err := os.MkdirAll(d, 0700); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(rc)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(d, "tested.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
}
func receipts(t *testing.T, p plan) string {
	t.Helper()
	root := t.TempDir()
	for _, dir := range []string{"receipt-core", "receipt-features", "receipt-deployment", "arm64"} {
		arch := "amd64"
		if dir == "arm64" {
			arch = dir
		}
		rc := receipt{arch, p, map[string]string{}}
		for service, i := range p.Images {
			d := i.Digest
			if d == "" {
				d = nativeDigest(service, i.SHA, arch)
			}
			rc.Digests[service] = d
		}
		writeReceipt(t, root, dir, rc)
	}
	return root
}
func candidate(t *testing.T, cmd runner, sha string) (release, error) {
	t.Helper()
	registry := &registry{cmd: cmd, image: testImage}
	p, err := registry.selectPlan(sha, false, false)
	if err != nil {
		return release{}, err
	}
	images, err := registry.publish(p, receipts(t, p), io.Discard)
	return images["app"], err
}
func (f *fakeRemote) publish(t *testing.T) release {
	t.Helper()
	r, err := candidate(t, f, f.head)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func (f *fakeRemote) reject(t *testing.T, message string) {
	t.Helper()
	if _, err := candidate(t, f, f.head); err == nil || !strings.Contains(err.Error(), message) {
		t.Fatalf("expected %q, got %v", message, err)
	}
}

func TestPublishDockerHubName(t *testing.T) {
	if !validImage("tiger-zero/new_level") {
		t.Fatal("valid Docker Hub name rejected")
	}
	for _, name := range []string{"host:5000/name", "registry.example/name", "org/repo:tag", "org/image@sha256:01",
		"a/b/c", "repo", "localhost/repo", "Capital/letters", "org/../repo", "-org/repo", "a/" + strings.Repeat("b", 254)} {
		if validImage(name) {
			t.Errorf("invalid image accepted: %q", name)
		}
	}
}

func TestPublishNumbering(t *testing.T) {
	for _, tc := range []struct{ existing, want string }{
		{"", "0.00"}, {"0.00", "0.0.1"}, {"0.0.9 0.0.2 0.00", "0.0.10"}, {"0.0.99 0.0.100", "0.0.101"},
		{"0.0.18446744073709551615", "0.0.18446744073709551616"},
	} {
		versions := map[string]string{}
		for _, v := range strings.Fields(tc.existing) {
			versions[v] = oldSHA
		}
		if got := nextVersion(versions); got != tc.want {
			t.Errorf("after %q got %s, want %s", tc.existing, got, tc.want)
		}
	}
}

func (f *fakeRemote) checkFirst(t *testing.T, r release) {
	t.Helper()
	db := f.refs[postgresSHA+oldSHA]
	want := map[string]string{"0.00": r.digest, "sha-" + oldSHA: r.digest, "latest": r.digest, postgres: db, postgresSHA + oldSHA: db, collaboration: f.refs[collaboration], fixed(collaboration, oldSHA): f.refs[collaboration]}
	if r.version != "0.00" || r.sha != oldSHA || r.digest == "" || db == "" || db == r.digest ||
		len(f.builds) != 3 || !maps.Equal(f.refs, want) || !maps.Equal(f.git, map[string]string{"0.00": oldSHA}) {
		t.Fatalf("unexpected release %+v after %d builds: Git %v, registry %v", r, len(f.builds), f.git, f.refs)
	}
}

func TestPublishRepeatSameCommit(t *testing.T) {
	f := newFakeRemote()
	first := f.publish(t)
	f.checkFirst(t, first)
	if again := f.publish(t); again != first {
		t.Fatalf("retry changed %+v to %+v", first, again)
	}
	f.checkFirst(t, first)
	for d := range f.configs {
		if f.reads[d] != 2 {
			t.Errorf("expected verification of %s on both attempts, got %d reads", d, f.reads[d])
		}
	}
}

func TestPublishResumeAfterFailures(t *testing.T) {
	for _, step := range []string{"sha-" + oldSHA, postgresSHA + oldSHA, fixed(collaboration, oldSHA), "0.00", postgres, collaboration, "latest", "git"} {
		t.Run(step, func(t *testing.T) {
			f := newFakeRemote()
			f.failAt = step
			f.reject(t, "interrupted at "+step)
			f.checkFirst(t, f.publish(t))
		})
	}
}

func TestPublishMissingIndex(t *testing.T) {
	f := newFakeRemote()
	r := f.publish(t)
	clear(f.refs)
	f.reject(t, "original image index is missing")
	if len(f.builds) != 3 || f.git[r.version] != oldSHA {
		t.Fatalf("unexpected rebuild or retag: %v %v", f.builds, f.git)
	}
}

func TestPublishRejectAppUnderPostgresTag(t *testing.T) {
	f := newFakeRemote()
	app := f.publish(t)
	f.refs[postgresSHA+oldSHA] = app.digest
	f.reject(t, "disagrees with index")
	if len(f.builds) != 3 {
		t.Fatal("rebuilt a mismatched image")
	}
}

func TestPublishFixedTagCollision(t *testing.T) {
	f := newFakeRemote()
	f.head = newSHA
	r := f.publish(t)
	f.git[r.version] = oldSHA
	f.head = oldSHA
	f.reject(t, "Conflicting release")
	if len(f.builds) != 3 || f.refs[r.version] != r.digest {
		t.Fatal("published over a conflicting release")
	}
}

func TestPublishUpgradeFromApplicationOnly(t *testing.T) {
	f := newFakeRemote()
	old := f.index("sha-"+oldSHA, "0.00", oldSHA)
	f.git["0.00"] = oldSHA
	f.refs["0.00"], f.refs["latest"] = old, old
	f.head = newSHA
	r := f.publish(t)
	if r.version != "0.0.1" || f.refs["0.00"] != old || f.refs["latest"] != r.digest ||
		f.refs[postgres] == "" || f.refs[postgres] != f.refs[postgresSHA+newSHA] || f.refs[postgresSHA+oldSHA] != "" ||
		!maps.Equal(f.git, map[string]string{"0.00": oldSHA, "0.0.1": newSHA}) {
		t.Fatalf("incorrect application-only upgrade: %v %v", f.git, f.refs)
	}
}

func TestPublishKeepsHistoricalPostgresTags(t *testing.T) {
	f := newFakeRemote()
	old := f.index("sha-"+oldSHA, "0.0.5", oldSHA)
	f.git["0.0.5"] = oldSHA
	f.refs["0.0.5"], f.refs["latest"] = old, old
	// Invalid digests make any attempt to inspect the previous line fail.
	history := map[string]string{"postgres-17.6": "old-db", "postgres-17.6-sha-" + oldSHA: "old-db",
		"postgres-17.6-sha-" + strings.Repeat("3", 40): "other-db"}
	maps.Copy(f.refs, history)
	f.head, f.failAt = newSHA, "latest"
	f.reject(t, "interrupted at latest")
	if f.refs["latest"] != old || f.refs[postgres] == "" || f.refs[postgres] != f.refs[postgresSHA+newSHA] {
		t.Fatalf("companion must be promoted first: %v", f.refs)
	}
	r := f.publish(t)
	if r.version != "0.0.6" || f.refs["latest"] != r.digest || len(f.builds) != 3 {
		t.Fatalf("unexpected retry: %+v %v", r, f.refs)
	}
	for tag, digest := range history {
		if f.refs[tag] != digest {
			t.Errorf("historical tag %s changed", tag)
		}
	}
}

func TestPublishFailedPromotionDoesNotRollBackCompanion(t *testing.T) {
	f := newFakeRemote()
	f.publish(t)
	f.head, f.failAt = newSHA, "latest"
	f.reject(t, "interrupted at latest")
	f.head = oldSHA
	f.publish(t)
	if f.refs[postgres] != f.refs[postgresSHA+newSHA] || f.refs[collaboration] != f.refs[fixed(collaboration, newSHA)] {
		t.Fatalf("rolled back companion: %v", f.refs)
	}
	f.head = newSHA
	r := f.publish(t)
	if r.digest != f.refs["latest"] || len(f.builds) != 6 {
		t.Fatalf("unexpected promotion: %v", f.refs)
	}
}

func TestPublishOrphanReservesVersion(t *testing.T) {
	f := newFakeRemote()
	f.failAt = "0.00"
	f.reject(t, "interrupted at 0.00")
	f.head = newSHA
	newer := f.publish(t)
	f.head = oldSHA
	older := f.publish(t)
	if newer.version != "0.0.1" || older.version != "0.00" || f.refs["latest"] != newer.digest ||
		f.refs[postgres] != f.refs[postgresSHA+newSHA] || len(f.builds) != 6 {
		t.Fatalf("lost or misassigned orphan: %v %v", f.git, f.refs)
	}
}

func TestPublishLateFirstAttempt(t *testing.T) {
	f := newFakeRemote()
	f.head = newSHA
	newer := f.publish(t)
	f.head = oldSHA
	older := f.publish(t)
	if older.version != "0.0.1" || f.refs["latest"] != newer.digest || f.refs[older.version] != older.digest ||
		f.refs[postgres] != f.refs[postgresSHA+newSHA] || f.refs[postgres] == f.refs[postgresSHA+oldSHA] {
		t.Fatalf("late ancestor displaced a newer image: %v", f.refs)
	}
}

func TestPublishDivergentCompanion(t *testing.T) {
	f := newFakeRemote()
	old := f.publish(t)
	// The database has advanced on another branch, without a Git release
	// tag. Looking only at application history would roll the database back.
	divergent := strings.Repeat("3", 40)
	db := f.index(postgresSHA+divergent, postgres, divergent)
	f.refs[postgres] = db
	f.head = newSHA
	r := f.publish(t)
	if f.refs["latest"] != old.digest || f.refs[postgres] != db ||
		f.refs[r.version] != r.digest || f.git[r.version] != newSHA || f.refs[postgresSHA+newSHA] == "" {
		t.Fatalf("incorrect promotion across divergent history: %v %v", f.git, f.refs)
	}
}

func (f *fakeRemote) plan(t *testing.T, force, checkOnly bool) plan {
	t.Helper()
	r := &registry{cmd: f, image: testImage}
	p, err := r.selectPlan(f.head, force, checkOnly)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func (f *fakeRemote) reuseExcept(changed string) {
	for _, s := range services {
		f.reuse[s] = s != changed
	}
}

func TestSelectiveRelease(t *testing.T) {
	for _, changed := range []string{"app", "postgres", "collaboration", ""} {
		t.Run(changed, func(t *testing.T) {
			f := newFakeRemote()
			prior := f.publish(t)
			prev := maps.Clone(f.refs)
			f.head = newSHA
			f.reuseExcept(changed)
			p := f.plan(t, false, false)
			for _, s := range services {
				item := p.Images[s]
				if s == changed {
					if item.Digest != "" || item.SHA != newSHA {
						t.Fatalf("reused changed service %s", s)
					}
				} else if item.Digest != prev[tags[s]] || item.SHA != oldSHA {
					t.Fatalf("rebuilt unchanged service %s", s)
				}
			}
			if changed != "" {
				f.failAt = "git"
				f.reject(t, "interrupted at git")
				clear(f.reuse) // A retry must never re-evaluate the old selection.
			}
			app := f.publish(t)
			if changed == "" {
				if app != prior || len(f.git) != 1 || len(f.builds) != 3 || !maps.Equal(f.refs, prev) {
					t.Fatal("unnecessary release")
				}
				for d := range f.configs {
					if f.reads[d] != 2 {
						t.Fatal("skipped verification")
					}
				}
				f.reuse["app"] = false
				if f.publish(t).version != "0.0.1" {
					t.Fatal("skipped a version")
				}
				return
			}
			if len(f.builds) != 4 || f.git["0.0.1"] != newSHA || f.refs["0.0.1"] != app.digest || f.refs[tags[changed]] == prev[tags[changed]] {
				t.Fatal("wrong partial update")
			}
			if changed != "app" && (app != prior || f.refs[fixed("app", newSHA)] != "") {
				t.Fatal("lost app identity")
			}
			f.head = oldSHA
			f.publish(t)
			if f.refs[tags[changed]] != f.refs[fixed(changed, newSHA)] {
				t.Fatal("rolled back newer image")
			}
		})
	}
}

func TestForceBuildAndBaseChange(t *testing.T) {
	f := newFakeRemote()
	f.publish(t)
	f.reuseExcept("")
	for _, checkOnly := range []bool{false, true} {
		for _, item := range f.plan(t, true, checkOnly).Images {
			if (item.Digest == "") != checkOnly {
				t.Fatal("invalid force policy on already published commit")
			}
		}
	}
	f.head = newSHA
	for _, item := range f.plan(t, true, false).Images {
		if item.Digest != "" {
			t.Fatal("reused image despite forced rebuild")
		}
	}
	f.versions[collaboration] = "sha256:" + strings.Repeat("c", 64)
	delete(f.refs, postgresSHA+oldSHA)
	p := f.plan(t, false, false)
	if p.Images["app"].Digest != f.refs["latest"] || p.Images["postgres"].Digest != "" || p.Images[collaboration].Digest != "" {
		t.Fatal(p)
	}
}

func TestUpgradeFromTwoImages(t *testing.T) {
	f := newFakeRemote()
	f.refs["latest"] = f.index("sha-"+oldSHA, "0.00", oldSHA)
	f.refs["0.00"] = f.refs["latest"]
	f.git["0.00"] = oldSHA
	f.refs[postgres] = f.index(postgresSHA+oldSHA, postgres, oldSHA)
	f.head, f.failAt = newSHA, collaboration
	f.reject(t, "interrupted at collaboration")
	if f.refs["latest"] != f.refs["0.00"] {
		t.Fatal("app advanced before collaboration")
	}
	if f.publish(t).version != "0.0.1" || f.refs[fixed(collaboration, oldSHA)] != "" || len(f.builds) != 3 {
		t.Fatal("bad two-service upgrade")
	}
	f.refs[fixed(collaboration, newSHA)] = f.refs[postgres]
	f.reject(t, "disagrees with index")
}

func TestLegacySelectiveRelease(t *testing.T) {
	f := newFakeRemote()
	for _, s := range services {
		version := tags[s]
		if s == "app" {
			version = "0.00"
		}
		f.refs[tags[s]] = f.index(fixed(s, oldSHA), version, oldSHA)
	}
	f.git["0.00"] = oldSHA
	f.refs["0.00"] = f.refs["latest"]
	f.head = newSHA
	f.reuseExcept("app")
	app := f.publish(t)
	f.head = oldSHA
	if len(f.builds) != 1 || f.publish(t).version != "0.00" || f.refs["latest"] != app.digest {
		t.Fatal("legacy retry changed service selection")
	}
}

func TestMixedRetry(t *testing.T) {
	f := newFakeRemote()
	f.publish(t)
	f.head = newSHA
	f.reuse[collaboration] = true
	f.failAt = fixed("app", newSHA)
	f.reject(t, "interrupted")
	clear(f.reuse)
	app := f.publish(t)
	var b bundle
	if err := json.Unmarshal([]byte(app.bundle), &b); err != nil {
		t.Fatal(err)
	}
	if len(f.builds) != 5 || b.Sources[collaboration] != oldSHA || b.Sources["postgres"] != newSHA {
		t.Fatal("lost original service revisions")
	}
}

func TestNativeReceipts(t *testing.T) {
	for _, group := range []string{"receipt-core", "receipt-features", "receipt-deployment", "arm64"} {
		t.Run(group, func(t *testing.T) {
			f := newFakeRemote()
			r := &registry{cmd: f, image: testImage}
			p := f.plan(t, false, false)
			dir := receipts(t, p)
			file := filepath.Join(dir, group, "tested.json")
			data, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			if err = os.Rename(file, file+".save"); err != nil {
				t.Fatal(err)
			}
			if _, err = r.publish(p, dir, io.Discard); err == nil {
				t.Fatal("accepted missing receipt")
			}
			var rc receipt
			if err = json.Unmarshal(data, &rc); err != nil {
				t.Fatal(err)
			}
			if group == "arm64" {
				rc.Plan.Commit = newSHA
			} else {
				rc.Digests["app"] = nativeDigest("app", newSHA, "amd64")
			}
			writeReceipt(t, dir, group, rc)
			if _, err = r.publish(p, dir, io.Discard); err == nil || len(f.refs)+len(f.git) != 0 {
				t.Fatal("accepted mixed receipts")
			}
		})
	}
}

func TestRetryOriginalPlan(t *testing.T) {
	f := newFakeRemote()
	p := f.plan(t, false, false)
	dir := receipts(t, p)
	run := func() error {
		r := &registry{cmd: f, image: testImage}
		_, err := r.publish(p, dir, io.Discard)
		return err
	}
	f.failAt = postgresSHA + oldSHA
	if err := run(); err == nil {
		t.Fatal("expected failure")
	}
	file := filepath.Join(dir, "arm64", "tested.json")
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	bad := strings.Replace(string(data), nativeDigest("app", oldSHA, "arm64"), nativeDigest("app", newSHA, "arm64"), 1)
	if err = os.WriteFile(file, []byte(bad), 0600); err != nil {
		t.Fatal(err)
	}
	if err = run(); err == nil || !strings.Contains(err.Error(), "platforms differ") || len(f.git) > 0 {
		t.Fatal(err)
	}
	if err = os.WriteFile(file, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err = run(); err != nil || len(f.builds) != 3 || f.git["0.00"] != oldSHA {
		t.Fatal(err)
	}
}

func TestPinComposeActualSources(t *testing.T) {
	if err := exec.Command("docker", "compose", "version").Run(); err != nil {
		if os.Getenv("GITHUB_ACTIONS") == "true" {
			t.Fatal(err)
		}
		t.Skipf("Docker Compose unavailable: %v", err)
	}
	f := newFakeRemote()
	f.publish(t)
	f.head = newSHA
	f.reuseExcept("postgres")
	r := &registry{cmd: f, image: testImage}
	p := f.plan(t, false, false)
	images, err := r.publish(p, receipts(t, p), io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(t.TempDir(), "docker-compose.yml")
	if err = r.pinCompose("../../compose.yaml", dest, images); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	for _, tag := range []string{fixed("app", oldSHA), fixed("postgres", newSHA), fixed(collaboration, oldSHA)} {
		if !strings.Contains(string(data), testImage+":"+tag+"@"+f.refs[tag]) {
			t.Fatal("incorrect pin for " + tag)
		}
	}
}
