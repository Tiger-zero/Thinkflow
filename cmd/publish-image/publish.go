package main

import (
	"fmt"
	"io"
	"maps"
	"math/big"
	"regexp"
	"slices"
	"strings"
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

// A partially published index reserves its version even before the Git tag
// exists. Keep database images separate from the application version sequence.
type publication struct {
	registry
	gitTags          map[string]string
	byVersion, bySHA map[string]string
	apps, databases  map[string]release
}

func (p *publication) record(version, sha string) error {
	if p.byVersion[version] != "" && p.byVersion[version] != sha || p.bySHA[sha] != "" && p.bySHA[sha] != version {
		return fmt.Errorf("Conflicting release assignments for %s, %s", version, sha)
	}
	p.byVersion[version], p.bySHA[sha] = sha, version
	return nil
}

func (p *publication) observe(tag string, required bool) (release, error) {
	digest, err := p.digest(tag)
	if err != nil {
		return release{}, err
	}
	if digest == "" {
		if required {
			return release{}, fmt.Errorf("listed tag %s disappeared", tag)
		}
		return release{}, nil
	}
	rel, err := p.readRelease(digest)
	if err != nil {
		return release{}, err
	}
	index := p.apps
	if rel.version == postgres {
		index = p.databases
		if tag != postgres && tag != postgresSHA+rel.sha {
			return release{}, fmt.Errorf("tag %s disagrees with index %s", tag, digest)
		}
	} else {
		if tag != rel.version && tag != "sha-"+rel.sha && tag != "latest" {
			return release{}, fmt.Errorf("tag %s disagrees with index %s", tag, digest)
		}
		if err := p.record(rel.version, rel.sha); err != nil {
			return release{}, err
		}
	}
	if old, ok := index[rel.sha]; ok && old != rel {
		return release{}, fmt.Errorf("multiple digests for %s", rel.sha)
	}
	index[rel.sha] = rel
	return rel, nil
}

func (p *publication) discover() error {
	for version, sha := range p.gitTags {
		if err := p.record(version, sha); err != nil {
			return err
		}
	}
	// Only Git records complete releases. Check orphaned version and SHA
	// tags against that initial set, even if they refer to the same commit.
	recorded := maps.Clone(p.bySHA)
	raw, err := p.lookup("ls", p.image)
	if err != nil {
		return err
	}
	tags := strings.Fields(raw)
	slices.Sort(tags)
	for _, tag := range tags {
		orphan := versionPattern.MatchString(tag) && p.gitTags[tag] == ""
		if strings.HasPrefix(tag, "sha-") || strings.HasPrefix(tag, postgresSHA) {
			sha := tag[strings.LastIndexByte(tag, '-')+1:]
			orphan = shaPattern.MatchString(sha) && recorded[sha] == ""
		}
		if orphan {
			if _, err := p.observe(tag, true); err != nil {
				return err
			}
		}
	}
	return nil
}

func (p *publication) ensure(index map[string]release, version, sha, tag string) (release, error) {
	rel, ok := index[sha]
	if !ok {
		if p.gitTags[version] != "" {
			return release{}, fmt.Errorf("Git records v%s but its original image index is missing", version)
		}
		if err := p.build(version, sha, tag); err != nil {
			return release{}, err
		}
		var err error
		rel, err = p.observe(tag, true)
		if err != nil {
			return release{}, err
		}
	}
	if rel.version != version || rel.sha != sha {
		return release{}, fmt.Errorf("build returned an unexpected release identity")
	}
	if err := p.verify(rel); err != nil {
		return release{}, err
	}
	return rel, p.assign(tag, rel.digest, nil)
}

func (p *publication) canPromote(sha string) (bool, error) {
	history, err := p.cmd.output("git", "rev-list", sha)
	if err != nil {
		return false, err
	}
	ancestors := make(map[string]bool)
	for commit := range strings.Lines(history) {
		ancestors[strings.TrimSpace(commit)] = true
	}
	for commit := range p.bySHA {
		if !ancestors[commit] {
			return false, nil
		}
	}
	for commit := range p.databases {
		if !ancestors[commit] {
			return false, nil
		}
	}
	return true, nil
}

func publish(cmd runner, image, sha string, out io.Writer) (release, error) {
	if !validImage(image) {
		return release{}, fmt.Errorf("DOCKERHUB_IMAGE must be a Docker Hub namespace/repository without a host or tag")
	}
	if !shaPattern.MatchString(sha) {
		return release{}, fmt.Errorf("invalid GITHUB_SHA")
	}
	head, err := cmd.output("git", "rev-parse", "HEAD")
	if err != nil {
		return release{}, err
	}
	if sha != head {
		return release{}, fmt.Errorf("GITHUB_SHA must match the checked-out commit")
	}
	gitTags, err := gitVersions(cmd)
	if err != nil {
		return release{}, err
	}
	p := publication{
		registry: registry{cmd: cmd, image: image, indexes: make(map[string]imageIndex)},
		gitTags:  gitTags, byVersion: make(map[string]string), bySHA: make(map[string]string),
		apps: make(map[string]release), databases: make(map[string]release),
	}
	if err := p.discover(); err != nil {
		return release{}, err
	}
	appTag, dbTag := "sha-"+sha, postgresSHA+sha
	previous := make(map[string]string)
	for _, tag := range []string{"latest", postgres, appTag, dbTag} {
		rel, err := p.observe(tag, false)
		if err != nil {
			return release{}, err
		}
		previous[tag] = rel.digest
	}
	version := p.bySHA[sha]
	if version == "" {
		version = nextVersion(p.byVersion)
	}
	if _, err := p.observe(version, false); err != nil {
		return release{}, err
	}
	if err := p.record(version, sha); err != nil {
		return release{}, err
	}
	app, err := p.ensure(p.apps, version, sha, appTag)
	if err != nil {
		return release{}, err
	}
	db, err := p.ensure(p.databases, postgres, sha, dbTag)
	if err != nil {
		return release{}, err
	}
	if err := p.assign(version, app.digest, nil); err != nil {
		return release{}, err
	}

	// Completion order does not imply ancestry. A late or divergent commit
	// keeps its fixed tags but must not roll either moving tag back.
	promote, err := p.canPromote(sha)
	if err != nil {
		return release{}, err
	}
	expected := map[string]string{version: app.digest, appTag: app.digest, dbTag: db.digest}
	appStatus, dbStatus := "skipped (newer or divergent release)", "skipped"
	if promote {
		expected[postgres], expected["latest"] = db.digest, app.digest
		// Publish the companion first, so latest always has its database.
		for _, tag := range []string{postgres, "latest"} {
			prior := previous[tag]
			if err := p.assign(tag, expected[tag], &prior); err != nil {
				return release{}, err
			}
		}
		appStatus, dbStatus = "published", "published"
	}
	if gitTags[version] == "" {
		if err := cmd.run("git", "push", "origin", sha+":refs/tags/v"+version); err != nil {
			return release{}, err
		}
	}
	refs, err := gitVersions(cmd)
	if err != nil {
		return release{}, err
	}
	if refs[version] != sha {
		return release{}, fmt.Errorf("Git tag v%s failed verification", version)
	}
	for _, tag := range slices.Sorted(maps.Keys(expected)) {
		if err := p.verifyTag(tag, expected[tag]); err != nil {
			return release{}, err
		}
	}
	fmt.Fprintf(out, "%s:%s %s %s linux/amd64 linux/arm64 latest=%s\n", image, version, appTag, app.digest, appStatus)
	fmt.Fprintf(out, "%s:%s %s linux/amd64 linux/arm64 %s=%s\n", image, dbTag, db.digest, postgres, dbStatus)
	return app, nil
}
