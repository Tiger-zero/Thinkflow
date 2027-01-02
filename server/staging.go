package server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"golang.org/x/sys/unix"
)

type stagedAsset struct {
	ID, Name, MIME, SHA256, Path string
	Size                         int64
}

type stagedReader struct {
	ctx context.Context
	src io.Reader
}

func (s stagedReader) Read(p []byte) (int, error) {
	if err := s.ctx.Err(); err != nil {
		return 0, err
	}
	return s.src.Read(p)
}

// MultipartReader returns fragments of about 4 KiB. Let bufio read directly
// into one buffer and coalesce both file writes and hash updates. Flush the
// final partial block before syncing or consulting the staged file.
func copyAsset(dst io.Writer, src io.Reader) (int64, error) {
	w := bufio.NewWriterSize(dst, 32<<10)
	n, err := io.Copy(w, src)
	if err == nil {
		err = w.Flush()
	}
	return n, err
}

type imageSize struct{ width, height int }

// Hash while writing. The request owns the entire temporary directory, even
// if a read, sync or subsequent validation fails.
func stageAsset(ctx context.Context, dir string, src io.Reader, name, kind string, limit int64, hint *imageSize) (stagedAsset, error) {
	f, err := os.CreateTemp(dir, "part-*")
	if err != nil {
		return stagedAsset{}, err
	}
	digest := sha256.New()
	n, err := copyAsset(io.MultiWriter(f, digest), io.LimitReader(stagedReader{ctx, src}, limit+1))
	if n > limit {
		err = fail(413, "文件超过大小限制")
	}
	if err == nil {
		err = f.Sync()
	}
	// ReadAt leaves the write offset intact. ZIP imports already have layout
	// information and do not request a hint.
	if err == nil && hint != nil {
		hint.width, hint.height = imageDimensions(f, n, kind)
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return stagedAsset{}, err
	}
	return stagedAsset{ID: uuid.NewString(), Name: name, MIME: kind, SHA256: hex.EncodeToString(digest.Sum(nil)), Path: f.Name(), Size: n}, nil
}

// A stage stays locked from the first byte until commit or rollback. Another
// process starting on the same volume must skip requests still in progress.
type assetStage struct {
	app                *App
	dir                string
	lock               *os.File
	pending, committed bool
}

func lockStage(dir string, flags int) (*os.File, error) {
	marker := filepath.Join(dir, "thinkflow.lock")
	f, err := os.OpenFile(marker, os.O_RDWR|unix.O_NOFOLLOW|flags, 0600)
	if err != nil {
		return nil, err
	}
	if err = unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func (a *App) newStage() (*assetStage, error) {
	incoming := filepath.Join(a.assetDir, ".incoming")
	if err := os.MkdirAll(incoming, 0700); err != nil {
		return nil, err
	}
	if err := backupDir(incoming); err != nil {
		return nil, err
	}
	dir := filepath.Join(incoming, "write-"+uuid.NewString())
	if err := os.Mkdir(dir, 0700); err != nil {
		return nil, err
	}
	lock, err := lockStage(dir, os.O_CREATE|os.O_EXCL)
	if err != nil {
		os.Remove(dir)
		return nil, err
	}
	return &assetStage{app: a, dir: dir, lock: lock}, nil
}

type pendingFiles struct {
	Instance string
	New      []string
}

// Record only paths that did not already exist. Each rename publishes a
// complete, synced file of the same SHA-256, even for concurrent uploads.
// The journal is durable before the first rename, while the DB transaction
// is still holding the shared backup lock.
func (s *assetStage) publish(ctx context.Context, instance string, files []stagedAsset) error {
	root := s.app.assetDir
	journal := pendingFiles{Instance: instance}
	dirs := map[string]bool{}
	for _, f := range files {
		path := assetPath(root, f.SHA256)
		dir := filepath.Dir(path)
		if !dirs[dir] {
			if err := os.MkdirAll(dir, 0700); err != nil {
				return err
			}
			if err := backupDir(dir); err != nil {
				return err
			}
			dirs[dir] = true
		}
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			journal.New = append(journal.New, f.SHA256)
		} else if err != nil {
			return err
		} else if !info.Mode().IsRegular() {
			return errors.New("附件路径不是普通文件")
		}
	}
	if len(journal.New) > 0 {
		data, err := json.Marshal(journal)
		if err != nil {
			return err
		}
		dir := s.dir
		if err := writeBackupFile(filepath.Join(dir, "pending.tmp"), bytes.NewReader(data)); err != nil {
			return err
		}
		if err := os.Rename(filepath.Join(dir, "pending.tmp"), filepath.Join(dir, "pending.json")); err != nil {
			return err
		}
		s.pending = true
		if err := syncDir(dir); err != nil {
			return err
		}
		if err := syncDir(filepath.Dir(dir)); err != nil {
			return err
		}
		if err := syncDir(root); err != nil {
			return err
		}
	}
	for _, f := range files {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := os.Rename(f.Path, assetPath(root, f.SHA256)); err != nil {
			return err
		}
	}
	for dir := range dirs {
		if err := syncDir(dir); err != nil {
			return err
		}
	}
	return nil
}

// A lost COMMIT acknowledgement is ambiguous. Reacquiring the exclusive
// maintenance lock waits for all in-flight publications, including commits
// on a disconnected connection. Never remove a blob referenced by any owner.
func (s *assetStage) rollbackFiles(ctx context.Context) error {
	path := filepath.Join(s.dir, "pending.json")
	info, err := backupFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Size() > 64<<10 {
		return errors.New("暂存附件清单过大")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var journal pendingFiles
	if err = json.Unmarshal(b, &journal); err != nil {
		return err
	}
	return s.app.maintenance(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT DISTINCT h FROM unnest($1::text[]) AS hashes(h)
            WHERE (SELECT instance_id FROM backup_settings)=$2
            AND NOT EXISTS (SELECT 1 FROM assets WHERE sha256=h)`, journal.New, journal.Instance)
		if err != nil {
			return err
		}
		hashes, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		for _, sha := range hashes {
			if !backupHashPattern.MatchString(sha) {
				return errors.New("无效的暂存附件摘要")
			}
			path := assetPath(s.app.assetDir, sha)
			if err := backupDir(filepath.Dir(path)); errors.Is(err, os.ErrNotExist) {
				continue
			} else if err != nil {
				return err
			}
			if err := os.Remove(path); errors.Is(err, os.ErrNotExist) {
				continue
			} else if err != nil {
				return err
			}
			if err := syncDir(filepath.Dir(path)); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *assetStage) cleanup(ctx context.Context) error {
	defer s.lock.Close()
	if s.pending && !s.committed {
		if err := s.rollbackFiles(ctx); err != nil {
			return err
		}
	}
	return os.RemoveAll(s.dir)
}

func (s *assetStage) close() {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := s.cleanup(ctx); err != nil {
		log.Printf("暂存附件清理待下次启动重试 (%T)", err)
	}
}

func (a *App) recoverStages(ctx context.Context) error {
	incoming := filepath.Join(a.assetDir, ".incoming")
	if err := backupDir(incoming); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	dirs, err := os.ReadDir(incoming)
	if err != nil {
		return err
	}
	for _, d := range dirs {
		suffix, owned := strings.CutPrefix(d.Name(), "write-")
		if !d.IsDir() || !owned || !validUUID(suffix) {
			continue
		}
		dir := filepath.Join(incoming, d.Name())
		lock, err := lockStage(dir, 0)
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, unix.EWOULDBLOCK) {
			continue
		}
		if err != nil {
			return err
		}
		s := assetStage{app: a, dir: dir, lock: lock, pending: true}
		if err := s.cleanup(ctx); err != nil {
			log.Printf("无法核对暂存附件，已保留 %s (%T)", d.Name(), err)
		}
	}
	return nil
}
