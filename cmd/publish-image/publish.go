package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"math/big"
	"regexp"
	"slices"
	"strings"
	"sync"
)

var (
	shaPattern     = regexp.MustCompile(`^[0-9a-f]{40}$`)
	versionPattern = regexp.MustCompile(`^(0\.00|0\.0\.[1-9][0-9]*)$`)
)

func nextVersion(versions map[string]string) string {
	if len(versions) == 0 {
		return "0.00"
	}
	// Compare decimal suffixes numerically without wrapping back to an old tag.
	var maxPatch big.Int
	for v := range versions {
		if suffix, ok := strings.CutPrefix(v, "0.0."); ok {
			if n, ok := new(big.Int).SetString(suffix, 10); ok && n.Cmp(&maxPatch) > 0 {
				maxPatch.Set(n)
			}
		}
	}
	return "0.0." + maxPatch.Add(&maxPatch, big.NewInt(1)).String()
}

func gitVersions(cmd runner) (map[string]string, error) {
	raw, err := cmd.output("git", "ls-remote", "--tags", "origin")
	if err != nil {
		return nil, err
	}
	refs := make(map[string]string)
	for line := range strings.Lines(raw) {
		fields := strings.Fields(line)
		if len(fields) != 2 || !shaPattern.MatchString(fields[0]) {
			return nil, fmt.Errorf("invalid Git tag listing")
		}
		tag, ok := strings.CutPrefix(fields[1], "refs/tags/v")
		version, peeled := strings.CutSuffix(tag, "^{}")
		if ok && versionPattern.MatchString(version) && (peeled || refs[version] == "") {
			// Prefer an annotated tag's peeled commit to the tag object.
			refs[version] = fields[0]
		}
	}
	return refs, nil
}

var services = []string{"app", "postgres", "collaboration"}
var tags = map[string]string{"app": "latest", "postgres": postgres, "collaboration": collaboration}

func fixed(service, sha string) string {
	if service == "app" {
		return "sha-" + sha
	}
	return tags[service] + "-sha-" + sha
}

type image struct {
	SHA     string `json:"sha"`
	Version string `json:"version"`
	Digest  string `json:"digest"`
	Base    string `json:"base"`
}
type plan struct {
	Commit  string           `json:"commit"`
	Version string           `json:"version"`
	Images  map[string]image `json:"images"`
}
type bundle struct {
	// Preserve Python's sorted, compact JSON for retries of existing releases.
	Sources map[string]string `json:"sources"`
	Version string            `json:"version"`
}

func (p plan) bundle() string {
	b := bundle{map[string]string{}, p.Version}
	for service, item := range p.Images {
		b.Sources[service] = item.SHA
	}
	data, _ := json.Marshal(b)
	return string(data)
}

func (r *registry) readImage(service, tag string) (release, error) {
	digest, err := r.digest(tag)
	if err != nil || digest == "" {
		return release{}, err
	}
	rel, err := r.readRelease(digest)
	if err != nil {
		return release{}, err
	}
	if (service == "app" && !versionPattern.MatchString(rel.version)) || (service != "app" && rel.version != tags[service]) || (tag != tags[service] && tag != fixed(service, rel.sha)) {
		return release{}, fmt.Errorf("tag %s disagrees with index %s", tag, digest)
	}
	return rel, nil
}

// Independent registry reads may overlap, never uploads or moving tag writes.
func parallel[T any](items []T, fn func(T) error) error {
	var wg sync.WaitGroup
	errs := make([]error, len(items))
	slots := make(chan struct{}, 3)
	for i, v := range items {
		wg.Go(func() { slots <- struct{}{}; errs[i] = fn(v); <-slots })
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

// Interrupted immutable pushes reserve their versions even before the Git
// tag is written. One changed image records all three real source commits.
type inventory struct {
	gitTags, byVersion, bySHA map[string]string
	sources                   map[string]string
	latest, current           map[string]release
	ancestors                 map[string]bool
	promote                   bool
	version                   string
}

func (p *inventory) record(version, sha string) error {
	if !versionPattern.MatchString(version) || !shaPattern.MatchString(sha) || p.byVersion[version] != "" && p.byVersion[version] != sha || p.bySHA[sha] != "" && p.bySHA[sha] != version {
		return fmt.Errorf("Conflicting release assignments for %s, %s", version, sha)
	}
	p.byVersion[version], p.bySHA[sha] = sha, version
	return nil
}

func (p *inventory) observe(rel release, sha string) error {
	if rel.sha == "" {
		return nil
	}
	p.promote = p.promote && p.ancestors[rel.sha]
	if rel.bundle != "" {
		var b bundle
		if err := json.Unmarshal([]byte(rel.bundle), &b); err != nil {
			return err
		}
		if err := p.record(b.Version, rel.sha); err != nil {
			return err
		}
		found := false
		for _, s := range services {
			if !shaPattern.MatchString(b.Sources[s]) {
				return fmt.Errorf("invalid %s source", s)
			}
			found = found || b.Sources[s] == rel.sha
		}
		if len(b.Sources) != len(services) || !found {
			return fmt.Errorf("invalid release sources")
		}
		if rel.sha == sha {
			if p.sources != nil && !maps.Equal(p.sources, b.Sources) {
				return fmt.Errorf("conflicting release sources")
			}
			p.sources = b.Sources
		}
	}
	if versionPattern.MatchString(rel.version) {
		return p.record(rel.version, rel.sha)
	}
	return nil
}

func (r *registry) discover(sha string) (*inventory, error) {
	if !validImage(r.image) || !shaPattern.MatchString(sha) {
		return nil, fmt.Errorf("invalid DOCKERHUB_IMAGE or GITHUB_SHA")
	}
	head, err := r.cmd.output("git", "rev-parse", "HEAD")
	if err != nil {
		return nil, err
	}
	if sha != head {
		return nil, fmt.Errorf("GITHUB_SHA must match the checked-out commit")
	}
	refs, err := gitVersions(r.cmd)
	if err != nil {
		return nil, err
	}
	history, err := r.cmd.output("git", "rev-list", sha)
	if err != nil {
		return nil, err
	}
	p := &inventory{gitTags: refs, byVersion: map[string]string{}, bySHA: map[string]string{}, ancestors: map[string]bool{}, latest: map[string]release{}, current: map[string]release{}, promote: true}
	for _, commit := range strings.Fields(history) {
		p.ancestors[commit] = true
	}
	for version, commit := range refs {
		if err := p.record(version, commit); err != nil {
			return nil, err
		}
		p.promote = p.promote && p.ancestors[commit]
	}
	raw, err := r.lookup("ls", r.image)
	if err != nil {
		return nil, err
	}
	// Resolve the six common tags concurrently with bounded concurrency.
	type lookup struct {
		service, tag string
		rel          release
	}
	var pending []*lookup
	for _, s := range services {
		pending = append(pending, &lookup{service: s, tag: tags[s]}, &lookup{service: s, tag: fixed(s, sha)})
	}
	if err := parallel(pending, func(l *lookup) error {
		rel, err := r.readImage(l.service, l.tag)
		l.rel = rel
		return err
	}); err != nil {
		return nil, err
	}
	recorded := maps.Clone(p.bySHA)
	for _, l := range pending {
		if l.tag == tags[l.service] {
			p.latest[l.service] = l.rel
		} else {
			p.current[l.service] = l.rel
		}
		if err := p.observe(l.rel, sha); err != nil {
			return nil, err
		}
	}
	listed := strings.Fields(raw)
	slices.Sort(listed)
	for _, tag := range listed {
		rev := tag[strings.LastIndexByte(tag, '-')+1:]
		if !shaPattern.MatchString(rev) || rev == sha || recorded[rev] != "" {
			continue
		}
		for _, s := range services {
			if tag != fixed(s, rev) {
				continue
			}
			rel, err := r.readImage(s, tag)
			if err != nil {
				return nil, err
			}
			if rel.digest == "" {
				return nil, fmt.Errorf("listed tag %s disappeared", tag)
			}
			if err = p.observe(rel, sha); err != nil {
				return nil, err
			}
		}
	}
	for _, tag := range listed {
		if !versionPattern.MatchString(tag) || p.byVersion[tag] != "" {
			continue
		}
		digest, err := r.digest(tag)
		if err != nil {
			return nil, err
		}
		if digest == "" {
			return nil, fmt.Errorf("listed version %s disappeared", tag)
		}
		rel, err := r.readRelease(digest)
		if err != nil {
			return nil, err
		}
		if rel.version != tag {
			return nil, fmt.Errorf("unaccounted numeric tag %s", tag)
		}
		if err = p.observe(rel, sha); err != nil {
			return nil, err
		}
	}
	p.version = p.bySHA[sha]
	if p.version == "" {
		p.version = nextVersion(p.byVersion)
	}
	return p, nil
}

func (r *registry) selectPlan(sha string, force, checkOnly bool) (plan, error) {
	inv, err := r.discover(sha)
	if err != nil {
		return plan{}, err
	}
	result := plan{sha, inv.version, map[string]image{}}
	for _, s := range services {
		old := inv.latest[s]
		var prior release
		switch {
		case force && checkOnly:
		case inv.sources != nil:
			source := inv.sources[s]
			prior, err = r.readImage(s, fixed(s, source))
			if err != nil {
				return plan{}, err
			}
			if prior.digest == "" && (source != sha || inv.gitTags[inv.version] != "") {
				return plan{}, fmt.Errorf("missing original image for %s at %s", s, source)
			}
		case inv.current[s].digest != "":
			prior = inv.current[s]
		case inv.gitTags[inv.version] != "":
			return plan{}, fmt.Errorf("Git records v%s but its original image index is missing", inv.version)
		case !force && inv.ancestors[old.sha]:
			digest, err := r.digest(fixed(s, old.sha))
			if err != nil {
				return plan{}, err
			}
			if digest == old.digest {
				reuse, err := r.cmd.output("python3", "-m", "scripts.image_inputs", "reuse", s, old.sha, old.base, r.image, old.digest)
				if err != nil {
					return plan{}, err
				}
				if reuse == "yes" {
					prior = old
				}
			}
		}
		if prior.digest != "" {
			result.Images[s] = image{prior.sha, prior.version, prior.digest, prior.base}
		} else {
			base, err := r.cmd.output("python3", "-m", "scripts.image_inputs", "base", s)
			if err != nil {
				return plan{}, err
			}
			version := tags[s]
			if s == "app" {
				version = inv.version
			}
			result.Images[s] = image{sha, version, "", base}
		}
	}
	return result, nil
}
