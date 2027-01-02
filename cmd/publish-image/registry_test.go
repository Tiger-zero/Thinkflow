package main

import (
	"errors"
	"fmt"
	"io"
	"maps"
	"os/exec"
	"strings"
	"testing"
)

// Override one read without bypassing the real parsing and publication logic.
type readOverride struct {
	runner
	key    string
	result string
	err    error
}

func (c readOverride) output(args ...string) (string, error) {
	if strings.Join(args, " ") == c.key {
		return c.result, c.err
	}
	return c.runner.output(args...)
}

func TestGitVersions(t *testing.T) {
	list := fmt.Sprintf("%s refs/tags/v0.00\n%s refs/tags/v0.00^{}\n%s refs/tags/v0.0.1\n%s refs/tags/v0.0.02\n%s refs/tags/other",
		newSHA, oldSHA, newSHA, oldSHA, oldSHA)
	refs, err := gitVersions(readOverride{key: "git ls-remote --tags origin", result: list})
	if err != nil || !maps.Equal(refs, map[string]string{"0.00": oldSHA, "0.0.1": newSHA}) {
		t.Fatal(refs, err)
	}
}

func TestPublishRejectsUncertainRemote(t *testing.T) {
	for _, tc := range []struct{ key, result, stderr string }{
		{"git rev-parse HEAD", newSHA, ""},
		{"git ls-remote --tags origin", "malformed", ""},
		{"crane ls " + testImage, "", "DENIED"},
		{"crane digest " + testImage + ":latest", "", "TOOMANYREQUESTS"},
		{"crane digest " + testImage + ":latest", "", "timeout"},
		{"crane digest " + testImage + ":latest", "", "UNAUTHORIZED"},
		{"crane digest " + testImage + ":latest", "", "NOT_MANIFEST_UNKNOWN"},
		{"crane digest " + testImage + ":latest", "", "UNAUTHORIZED (MANIFEST_UNKNOWN)"},
		{"crane digest " + testImage + ":latest", "", ""},
		{"crane digest " + testImage + ":latest", "sha256:123", ""},
	} {
		t.Run(tc.key+" "+tc.stderr, func(t *testing.T) {
			f := newFakeRemote()
			cmd := readOverride{runner: f, key: tc.key, result: tc.result}
			if tc.stderr != "" {
				cmd.err = &exec.ExitError{Stderr: []byte(tc.stderr)}
			}
			if _, err := publish(cmd, testImage, oldSHA, io.Discard); err == nil || len(f.builds)+len(f.refs)+len(f.git) != 0 {
				t.Fatalf("unreliable release state did not stop publication: %v", err)
			}
		})
	}
}

func TestPublishRejectsInvalidOCI(t *testing.T) {
	for _, tc := range []struct {
		name, field, value string
		config             bool
	}{
		{"duplicate platform", "arm64", "amd64", false},
		{"wrong os", "linux", "windows", false},
		{"wrong architecture", "amd64", "arm64", true},
		{"wrong revision", oldSHA, newSHA, true},
		{"wrong version", "0.00", "0.0.1", true},
		{"invalid child digest", "sha256:", "other:", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeRemote()
			tag := "sha-" + oldSHA
			d := f.index(tag, "0.00", oldSHA)
			if tc.config {
				for digest, v := range f.configs {
					f.configs[digest] = strings.ReplaceAll(v, tc.field, tc.value)
				}
			} else {
				f.manifests[d] = strings.ReplaceAll(f.manifests[d], tc.field, tc.value)
			}
			_, err := publish(f, testImage, oldSHA, io.Discard)
			if err == nil || len(f.builds)+len(f.git) != 0 || !maps.Equal(f.refs, map[string]string{tag: d}) {
				t.Fatalf("invalid image accepted or written: %v", err)
			}
		})
	}
}

func TestTagProtection(t *testing.T) {
	f := newFakeRemote()
	a := f.publish(t)
	b := f.refs[postgres]
	r := registry{cmd: f, image: testImage}
	if err := r.assign("0.00", b, nil); err == nil || f.refs["0.00"] != a.digest {
		t.Fatal("overwrote fixed tag")
	}
	prior := ""
	if err := r.assign("latest", b, &prior); err == nil || f.refs["latest"] != a.digest {
		t.Fatal("overwrote concurrent promotion")
	}
}

func TestRegistryMissing(t *testing.T) {
	cmd := readOverride{runner: newFakeRemote(), key: "crane ls " + testImage, err: fmt.Errorf("crane: %w", &exec.ExitError{Stderr: []byte("NAME_UNKNOWN")})}
	r := registry{cmd: cmd}
	if got, err := r.lookup("ls", testImage); err != nil || got != "" {
		t.Fatal(got, err)
	}
	// A valid namespace can itself be a word like "timeout".
	cmd.err = &exec.ExitError{Stderr: []byte("GET /v2/timeout/app/tags/list: NAME_UNKNOWN: Unknown name")}
	r.cmd = cmd
	if _, err := r.lookup("ls", testImage); err != nil {
		t.Fatal("path component mistaken for an error")
	}
	cmd.err = errors.New("MANIFEST_UNKNOWN")
	r.cmd = cmd
	if _, err := r.lookup("ls", testImage); err == nil {
		t.Fatal("unrelated errors must propagate")
	}
}
