package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
)

type receipt struct {
	Arch    string            `json:"arch"`
	Plan    plan              `json:"plan"`
	Digests map[string]string `json:"digests"`
}

// Each AMD64 check must have tested exactly the same candidate. A partial
// rerun may leave receipts from different builds of the same commit.
func testedDigests(root string, p plan) (map[string]map[string]string, error) {
	byService := map[string]map[string]string{}
	var core receipt
	for _, name := range []string{"receipt-core", "receipt-features", "receipt-deployment", "arm64"} {
		data, err := os.ReadFile(filepath.Join(root, name, "tested.json"))
		if err != nil {
			return nil, err
		}
		var got receipt
		if err = json.Unmarshal(data, &got); err != nil {
			return nil, err
		}
		arch := "amd64"
		switch name {
		case "arm64":
			arch = "arm64"
		case "receipt-core":
			core = got
		default:
			if !reflect.DeepEqual(got, core) {
				return nil, fmt.Errorf("%s tested different images", name)
			}
			continue
		}
		if got.Arch != arch || !reflect.DeepEqual(got.Plan, p) || len(got.Digests) != len(services) {
			return nil, fmt.Errorf("%s artifacts not from this release plan", arch)
		}
		for _, s := range services {
			digest := got.Digests[s]
			if !digestPattern.MatchString(digest) || (p.Images[s].Digest != "" && p.Images[s].Digest != digest) {
				return nil, fmt.Errorf("mismatched tested digest for %s/%s", s, arch)
			}
			if byService[s] == nil {
				byService[s] = map[string]string{}
			}
			byService[s][arch] = digest
		}
	}
	return byService, nil
}

// Assemble only the verified native archives. Never build in the job that
// holds push credentials. Compare the exact index bytes after transfer.
func (r *registry) upload(root, s, tag string, p plan, digests map[string]string) error {
	item := p.Images[s]
	attrs := map[string]string{prefix + "revision": item.SHA, prefix + "version": item.Version, bundleKey: p.bundle()}
	if item.Base != "" {
		attrs[baseKey] = item.Base
	}
	data, _ := json.Marshal(attrs)
	tested, _ := json.Marshal(digests)
	tmp, err := os.MkdirTemp("", "thinkflow-index-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	layout := filepath.Join(tmp, s)
	if err = r.cmd.run("python3", "-m", "scripts.verified_oci", root, s, item.SHA, item.Version, string(tested), layout, string(data)); err != nil {
		return err
	}
	index, err := os.ReadFile(filepath.Join(layout, "index.json"))
	if err != nil {
		return err
	}
	before, err := r.digest(tag)
	if err != nil {
		return err
	}
	if before != "" {
		return fmt.Errorf("fixed tag %s appeared during publication", tag)
	}
	if err = r.cmd.run("crane", "push", "--index", layout, r.image+":"+tag); err != nil {
		return err
	}
	return r.verifyTag(tag, fmt.Sprintf("sha256:%x", sha256.Sum256(index)))
}

func (r *registry) publish(p plan, root string, out io.Writer) (map[string]release, error) {
	inv, err := r.discover(p.Commit)
	if err != nil {
		return nil, err
	}
	if inv.version != p.Version {
		return nil, fmt.Errorf("release numbering changed since testing, retry the whole workflow")
	}
	if len(p.Images) != len(services) {
		return nil, fmt.Errorf("expected exactly three services")
	}
	tested, err := testedDigests(root, p)
	if err != nil {
		return nil, err
	}
	for _, s := range services {
		item := p.Images[s]
		if !inv.ancestors[item.SHA] || !shaPattern.MatchString(item.SHA) || inv.sources != nil && inv.sources[s] != item.SHA {
			return nil, fmt.Errorf("invalid source or inconsistent retry for %s", s)
		}
		if item.Digest == "" {
			version := tags[s]
			if s == "app" {
				version = p.Version
			}
			if item.SHA != p.Commit || item.Version != version {
				return nil, fmt.Errorf("bad release identity for %s", s)
			}
		}
	}
	expected := map[string]string{}
	images := map[string]release{}
	unchanged := inv.bySHA[p.Commit] == ""
	for _, s := range services {
		item := p.Images[s]
		tag := fixed(s, item.SHA)
		var rel release
		var children map[string]string
		if item.Digest != "" {
			rel, err = r.readImage(s, tag)
			if err != nil {
				return nil, err
			}
			if rel.digest != item.Digest {
				return nil, fmt.Errorf("tested %s missing or changed", tag)
			}
		} else {
			unchanged = false
			children = tested[s]
			rel = inv.current[s]
			if rel.digest == "" {
				if inv.gitTags[p.Version] != "" {
					return nil, fmt.Errorf("Git records a release but its original image index is missing")
				}
				if err = r.upload(root, s, tag, p, children); err != nil {
					return nil, err
				}
				rel, err = r.readImage(s, tag)
				if err != nil {
					return nil, err
				}
			}
			if rel.bundle != p.bundle() {
				return nil, fmt.Errorf("release record mismatch for %s", tag)
			}
		}
		if rel.version != item.Version {
			return nil, fmt.Errorf("version mismatch for %s", tag)
		}
		if err = r.verify(rel, children); err != nil {
			return nil, err
		}
		expected[tag] = rel.digest
		images[s] = rel
	}
	if unchanged {
		fmt.Fprintln(out, "Verified unchanged images without creating release tags.")
		return images, nil
	}
	expected[p.Version] = images["app"].digest
	if err = r.assign(p.Version, expected[p.Version], nil); err != nil {
		return nil, err
	}
	if inv.promote {
		// Both dependencies must be in place before making the app visible.
		for _, s := range []string{"postgres", "collaboration", "app"} {
			prior := inv.latest[s].digest
			tag := tags[s]
			expected[tag] = images[s].digest
			if err = r.assign(tag, expected[tag], &prior); err != nil {
				return nil, err
			}
		}
	}
	if inv.gitTags[p.Version] == "" {
		if err = r.cmd.run("git", "push", "origin", p.Commit+":refs/tags/v"+p.Version); err != nil {
			return nil, err
		}
	}
	refs, err := gitVersions(r.cmd)
	if err != nil {
		return nil, err
	}
	if refs[p.Version] != p.Commit {
		return nil, fmt.Errorf("Git tag v%s failed verification", p.Version)
	}
	if err = parallel(slices.Sorted(maps.Keys(expected)), func(tag string) error { return r.verifyTag(tag, expected[tag]) }); err != nil {
		return nil, err
	}
	fmt.Fprintf(out, "v%s %s stable tags promoted=%t\n", p.Version, p.Commit, inv.promote)
	for _, s := range services {
		fmt.Fprintf(out, "%s: %s@%s linux/amd64 linux/arm64\n", s, fixed(s, images[s].sha), images[s].digest)
	}
	return images, nil
}

func (r *registry) pinCompose(src, dst string, images map[string]release) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	template := string(data)
	pins := map[string]string{}
	for _, s := range services {
		rel := images[s]
		tag := fixed(s, rel.sha)
		if err = r.verifyTag(tag, rel.digest); err != nil {
			return err
		}
		pins[s] = r.image + ":" + tag + "@" + rel.digest
		template = strings.ReplaceAll(template, "tiger2896/new_level:"+tags[s], pins[s])
	}
	if err = os.WriteFile(dst, []byte(template), 0600); err != nil {
		return err
	}
	raw, err := r.cmd.output("docker", "compose", "-p", "thinkflow", "--env-file", os.DevNull, "-f", dst, "config", "--format", "json")
	if err != nil {
		return err
	}
	var cfg struct {
		Services map[string]struct {
			Image       string
			Environment map[string]*string
		}
	}
	if err = json.Unmarshal([]byte(raw), &cfg); err != nil {
		return err
	}
	if len(cfg.Services) != len(services) {
		return fmt.Errorf("unexpected Compose services")
	}
	for s, keys := range map[string][]string{"app": {"DB_PASSWORD", "COLLAB_SECRET"}, "postgres": {"DB_PASSWORD", "POSTGRES_PASSWORD"}, "collaboration": {"COLLAB_SECRET"}} {
		if cfg.Services[s].Image != pins[s] {
			return fmt.Errorf("unexpected Compose image for %s", s)
		}
		for _, k := range keys {
			if value := cfg.Services[s].Environment[k]; value == nil || *value != "" {
				return fmt.Errorf("Compose credentials must be blank")
			}
		}
	}
	return nil
}
