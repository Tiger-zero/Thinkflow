package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"strings"
	"sync"
)

const (
	prefix        = "org.opencontainers.image."
	postgres      = "postgres-18.7"
	postgresSHA   = postgres + "-sha-"
	collaboration = "collaboration"
	bundleKey     = "io.thinkflow.release"
	baseKey       = "io.thinkflow.base"
)

var (
	imagePattern   = regexp.MustCompile(`^[a-z0-9]+([-_]+[a-z0-9]+)*/[a-z0-9]+(([._]|__|-+)[a-z0-9]+)*$`)
	digestPattern  = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	failurePattern = regexp.MustCompile(`(?i)(^|[\s(])(UNAUTHORIZED|DENIED|TOOMANYREQUESTS|timeout|connection refused|connection reset|no such host|unexpected EOF)\b`)
	missingPattern = regexp.MustCompile(`\b(MANIFEST_UNKNOWN|NAME_UNKNOWN)\b`)
)

func validImage(image string) bool {
	return len(image) <= 255 && !strings.HasPrefix(image, "localhost/") && imagePattern.MatchString(image)
}

type release struct {
	version, sha, digest, bundle, base string
}

type imageIndex struct {
	Annotations map[string]string
	Manifests   []struct {
		Digest   string
		Platform struct{ OS, Architecture string }
	}
}

type registry struct {
	cmd     runner
	image   string
	indexes sync.Map // digest -> func() (imageIndex, error)
}

// Only explicit registry absence establishes that a tag is free. Do not
// interpret failed authentication, transport errors or rate limits as absence.
func (r *registry) lookup(action, ref string) (string, error) {
	value, err := r.cmd.output("crane", action, ref)
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		// Diagnostics can contain several registry responses. Surface the
		// failure category without printing credentials or raw command output.
		if reason := failurePattern.FindSubmatch(exit.Stderr); reason != nil {
			return "", fmt.Errorf("registry %s: %w", reason[2], err)
		}
		if missingPattern.Match(exit.Stderr) {
			return "", nil
		}
	}
	if err != nil {
		return "", err
	}
	if action == "digest" && !digestPattern.MatchString(value) {
		return "", fmt.Errorf("invalid digest returned for %s", ref)
	}
	return value, nil
}

func (r *registry) digest(tag string) (string, error) {
	return r.lookup("digest", r.image+":"+tag)
}

func (r *registry) manifest(digest string) (imageIndex, error) {
	get, _ := r.indexes.LoadOrStore(digest, sync.OnceValues(func() (imageIndex, error) {
		var index imageIndex
		raw, err := r.cmd.output("crane", "manifest", r.image+"@"+digest)
		if err != nil {
			return index, err
		}
		if err = json.Unmarshal([]byte(raw), &index); err != nil {
			return index, fmt.Errorf("invalid index %s: %w", digest, err)
		}
		return index, nil
	}))
	return get.(func() (imageIndex, error))()
}

func (r *registry) readRelease(digest string) (release, error) {
	index, err := r.manifest(digest)
	if err != nil {
		return release{}, err
	}
	version, sha := index.Annotations[prefix+"version"], index.Annotations[prefix+"revision"]
	if (version != postgres && version != collaboration && !versionPattern.MatchString(version)) || !shaPattern.MatchString(sha) || len(index.Manifests) == 0 {
		return release{}, fmt.Errorf("missing release identity on image index %s", digest)
	}
	return release{version, sha, digest, index.Annotations[bundleKey], index.Annotations[baseKey]}, nil
}

func (r *registry) verify(rel release, tested map[string]string) error {
	index, err := r.manifest(rel.digest)
	if err != nil {
		return err
	}
	found := make(map[string]bool)
	for _, child := range index.Manifests {
		arch := child.Platform.Architecture
		if child.Platform.OS != "linux" || (arch != "amd64" && arch != "arm64") || found[arch] {
			return fmt.Errorf("unexpected platform in %s: %s/%s", rel.digest, child.Platform.OS, arch)
		}
		if tested != nil && child.Digest != tested[arch] {
			return fmt.Errorf("published platforms differ from tested images for %s", arch)
		}
		if !digestPattern.MatchString(child.Digest) {
			return fmt.Errorf("invalid %s manifest digest", arch)
		}
		raw, err := r.cmd.output("crane", "config", r.image+"@"+child.Digest)
		if err != nil {
			return err
		}
		var config struct {
			OS, Architecture string
			Config           struct{ Labels map[string]string }
		}
		if err := json.Unmarshal([]byte(raw), &config); err != nil {
			return fmt.Errorf("invalid %s config: %w", arch, err)
		}
		if config.Architecture != arch || config.OS != "linux" {
			return fmt.Errorf("platform mismatch in %s config", arch)
		}
		labels := config.Config.Labels
		if labels[prefix+"revision"] != rel.sha || labels[prefix+"version"] != rel.version {
			return fmt.Errorf("commit or version mismatch in %s config", arch)
		}
		found[arch] = true
	}
	if len(found) != 2 {
		return fmt.Errorf("missing release platforms in %s", rel.digest)
	}
	return nil
}

func (r *registry) verifyTag(tag, want string) error {
	got, err := r.digest(tag)
	if err != nil {
		return err
	}
	if got != want {
		return fmt.Errorf("tag %s failed digest verification", tag)
	}
	return nil
}

// Fixed tags may only be created or verified. For a moving tag the caller
// supplies the digest it observed before the build (empty if absent).
func (r *registry) assign(tag, digest string, prior *string) error {
	before, err := r.digest(tag)
	if err != nil {
		return err
	}
	if prior != nil && before != *prior {
		return fmt.Errorf("%s changed during publication", tag)
	}
	if before == digest {
		return nil
	}
	if before != "" && prior == nil {
		return fmt.Errorf("fixed tag %s is already bound to %s", tag, before)
	}
	if err := r.cmd.run("crane", "tag", r.image+"@"+digest, tag); err != nil {
		return err
	}
	return r.verifyTag(tag, digest)
}
