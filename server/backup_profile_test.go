package server

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
)

// 0003 and 0009 share prefix 44, 0000 uses 9a.
func backupFixture(t *testing.T, dir string) []backupAsset {
	t.Helper()
	var assets []backupAsset
	for _, text := range []string{"0003", "0009", "0000"} {
		asset := backupAsset{SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(text))), Size: 4}
		path := filepath.Join(dir, asset.path())
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
		assets = append(assets, asset)
	}
	return assets
}

func TestBackupProfile(t *testing.T) {
	if _, err := exec.LookPath("pg_dump"); err != nil {
		t.Skip("install pg_dump for backup tests")
	}
	a := testApp(t)
	c := newPagesClient(t, a)
	a.registerBackups(c.mux)
	assets := backupFixture(t, a.assetDir)
	var content []M
	for _, asset := range assets {
		var id string
		err := a.db.QueryRow(t.Context(), `INSERT INTO assets(owner_id,name,mime,size,sha256)
			SELECT id,'test','text/plain',4,$1 FROM users RETURNING id`, asset.SHA256).Scan(&id)
		if err != nil {
			t.Fatal(err)
		}
		content = append(content, M{"type": "attachment", "attrs": M{"assetId": id}})
	}
	created := parsePageResult[pageMeta](t, c.call(t, "POST", "pages", M{
		"title": "测试附件", "doc": M{"type": "doc", "content": content},
	}, 201))
	page := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+created.ID, nil, 200))
	if normal := parsePageResult[M](t, c.call(t, "POST", "backups", nil, 200)); len(normal) != 1 || normal["id"] == nil {
		t.Fatal("unexpected diagnostics in default receipt")
	}
	req := httptest.NewRequest("POST", "/api/backups", nil)
	req.AddCookie(c.cookie)
	req.Header.Set("X-Thinkflow-Profile", "1")
	w := httptest.NewRecorder()
	c.mux.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatal("profile request failed", w.Code)
	}
	receipt := parsePageResult[struct {
		ID      string
		Profile struct {
			MS                           map[string]float64
			Assets, AssetBytes, DirSyncs int
		}
	}](t, w.Body.Bytes())
	p := receipt.Profile
	if p.Assets != 3 || p.AssetBytes != 12 {
		t.Fatalf("missing attachment totals: %+v", p)
	}
	for _, name := range []string{"maintenanceWait", "maintenanceHeld", "dump", "assetCopy", "assetReadback", "assetDirSync", "publish", "total"} {
		if p.MS[name] <= 0 || p.MS[name] > p.MS["total"] {
			t.Fatalf("invalid duration for %s: %+v", name, p.MS)
		}
	}
	t.Logf("profile: %+v", p)
	// Two child directories, assets root, staging package, published parent.
	if p.DirSyncs != 5 {
		t.Fatalf("directory syncs = %d, want 5", p.DirSyncs)
	}
	if _, err := a.backupStorage().verify(t.Context(), receipt.ID, ""); err != nil {
		t.Fatal(err)
	}
	t.Run("restore", func(t *testing.T) {
		if _, err := exec.LookPath("pg_restore"); err != nil {
			t.Skip("install pg_restore for restore tests")
		}
		// A later confirmed write must not change the restored snapshot.
		c.call(t, "PUT", "pages/"+page.ID+"/content", M{
			"baseVersion": 1, "baseInstanceId": page.InstanceID, "key": "after", "doc": liveDoc("备份后"),
		}, 200)
		target := testEmptyApp(t)
		target.backupDir = a.backupDir
		if err := target.backupCommand(t.Context(), []string{"restore", receipt.ID}); err != nil {
			t.Fatal(err)
		}
		for _, asset := range assets {
			if err := asset.verify(target.assetDir); err != nil {
				t.Fatal(err)
			}
		}
		var valid bool
		err := target.db.QueryRow(t.Context(), `SELECT head_version=1 AND
			(SELECT count(*) FROM page_versions WHERE page_id=$1)=1 AND
			(SELECT doc FROM page_versions WHERE page_id=$1 AND version=1)=$2::jsonb AND
			(SELECT count(*) FROM version_assets WHERE page_id=$1 AND version=1)=3
			FROM pages WHERE id=$1`, page.ID, page.Doc).Scan(&valid)
		if err != nil || !valid {
			t.Fatal("restored page, versions or asset references differ from snapshot", err)
		}
	})
}

func TestBackupAssetSyncErrors(t *testing.T) {
	src := t.TempDir()
	assets := backupFixture(t, src)
	for _, tc := range []struct {
		failAt string
		want   []string
	}{
		{"44", []string{"44"}},
		{"9a", []string{"44", "9a"}},
		{".", []string{"44", "9a", "."}},
	} {
		t.Run(tc.failAt, func(t *testing.T) {
			dst := t.TempDir()
			var synced []string
			failure := errors.New("directory sync failed")
			err := copyBackupAssets(t.Context(), assets, src, dst, nil, func(dir string) error {
				name, err := filepath.Rel(dst, dir)
				if err != nil {
					return err
				}
				synced = append(synced, name)
				// The full group must be present before the directory is synced.
				for _, asset := range assets {
					if name == "." || filepath.Dir(asset.path()) == name {
						if err := asset.verify(dst); err != nil {
							t.Fatal("incomplete directory at sync", err)
						}
					}
				}
				if name == tc.failAt {
					return failure
				}
				return syncDir(dir)
			})
			if !errors.Is(err, failure) || !slices.Equal(synced, tc.want) {
				t.Fatalf("synced %v: %v", synced, err)
			}
		})
	}
}

func TestBackupAssetReadbackBeforeSync(t *testing.T) {
	src, dst := t.TempDir(), t.TempDir()
	assets := backupFixture(t, src)
	if err := os.WriteFile(filepath.Join(src, assets[1].path()), []byte("fake"), 0600); err != nil {
		t.Fatal(err)
	}
	err := copyBackupAssets(t.Context(), assets, src, dst, nil, func(string) error {
		t.Fatal("directory synced before verifying the complete group")
		return nil
	})
	if !errors.Is(err, errInvalidPackage) {
		t.Fatal("same-size corruption not detected", err)
	}
}
