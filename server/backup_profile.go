package server

import "time"

// Per-request counters for an administrator's diagnostic backup. Never
// include filenames, checksums, identifiers or contents in the profile.
type backupProfile struct {
	start, last time.Time
	MS          map[string]float64 `json:"ms"`
	Assets      int                `json:"assets"`
	AssetBytes  int64              `json:"assetBytes"`
	DirSyncs    int                `json:"dirSyncs"`
}

func newBackupProfile() *backupProfile {
	now := time.Now()
	return &backupProfile{start: now, last: now, MS: make(map[string]float64)}
}

func (p *backupProfile) mark(phase string) time.Time {
	if p == nil {
		return time.Time{}
	}
	now := time.Now()
	p.MS[phase] += float64(now.Sub(p.last)) / float64(time.Millisecond)
	p.last = now
	return now
}

func (p *backupProfile) syncDir(dir string) error {
	if p != nil {
		p.DirSyncs++
	}
	return syncDir(dir)
}
