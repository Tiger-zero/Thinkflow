package server

import (
	"archive/zip"
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"
)

// The v1 writers produce a classic ZIP with a small, comment-free directory.
// Bound that directory before archive/zip allocates one File per record. The
// 16-bit entry count alone is not a limit (it can wrap).
func portableDirectory(file *os.File, size int64) (map[string]*zip.File, error) {
	if size > maxPortableSize {
		return nil, fail(413, "图文包超过 128 MiB。")
	}
	invalid := fail(400, "图文 ZIP 目录或文件格式不受支持。")
	var end [22]byte
	offset := size - int64(len(end))
	if offset < 0 {
		return nil, invalid
	}
	if _, err := file.ReadAt(end[:], offset); err != nil {
		return nil, invalid
	}
	order := binary.LittleEndian
	count := int(order.Uint16(end[10:]))
	dirSize := int64(order.Uint32(end[12:]))
	dirStart := int64(order.Uint32(end[16:]))
	if string(end[:4]) != "PK\x05\x06" || order.Uint16(end[20:]) != 0 || count < 4 || count > maxPortableAssets+5 ||
		dirSize > int64(count)*512 || dirStart+dirSize != offset {
		return nil, invalid
	}
	z, err := zip.NewReader(file, size)
	if err != nil || len(z.File) != count {
		return nil, invalid
	}
	files := make(map[string]*zip.File, count)
	var total uint64
	for _, f := range z.File {
		if files[f.Name] != nil || f.Flags & ^uint16(0x808) != 0 || f.Method != zip.Store || f.CompressedSize64 != f.UncompressedSize64 {
			return nil, invalid
		}
		if f.UncompressedSize64 > maxPortableSize-total {
			return nil, fail(413, "图文包解压后超过 128 MiB。")
		}
		total += f.UncompressedSize64
		if f.Name == "assets/" {
			if !f.Mode().IsDir() || f.UncompressedSize64 != 0 {
				return nil, invalid
			}
		} else if !f.Mode().IsRegular() {
			return nil, invalid
		}
		switch f.Name {
		case "manifest.json", "document.json":
			if f.UncompressedSize64 > maxPortableDoc {
				return nil, fail(413, "正文或清单超过 8 MiB。")
			}
		case "index.html", "document.md", "assets/":
		default:
			// The manifest below must match each such name exactly, including
			// its UUID and MIME-dependent extension. No path is ever extracted.
			if !strings.HasPrefix(f.Name, "assets/") {
				return nil, invalid
			}
		}
		files[f.Name] = f
	}
	delete(files, "assets/")
	for _, name := range []string{"manifest.json", "document.json", "document.md", "index.html"} {
		if files[name] == nil {
			return nil, fail(400, "图文包缺少必需文件。")
		}
	}
	return files, nil
}

func portableJSON(ctx context.Context, f *zip.File) ([]byte, error) {
	r, err := f.Open()
	if err != nil {
		return nil, fail(400, "无法读取图文包文件。")
	}
	defer r.Close()
	raw, err := io.ReadAll(stagedReader{ctx, r})
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil || !utf8.Valid(raw) || !validPortableJSON(raw, f.Name == "manifest.json") {
		return nil, fail(400, "图文包中的 JSON 文件损坏。")
	}
	return raw, nil
}

// json.Unmarshal merges duplicate object fields and accepts null in a
// string slice. Reject ambiguous input before allocating the typed arrays.
func validPortableJSON(raw []byte, manifest bool) bool {
	const maxNodes = 150000
	nodes := 1 // The root is a node, too.
	d := json.NewDecoder(bytes.NewReader(raw))
	var value func(string, int) bool
	value = func(field string, depth int) bool {
		token, err := d.Token()
		if err != nil || depth > 160 || manifest && token == nil {
			return false
		}
		switch token {
		case json.Delim('{'):
			fields := map[string]bool{}
			for d.More() {
				key, err := d.Token()
				s, ok := key.(string)
				s = strings.ToLower(s)
				if err != nil || !ok || fields[s] || !value(s, depth+1) {
					return false
				}
				fields[s] = true
			}
			if manifest && field == "assets" && !fields["size"] {
				return false
			}
		case json.Delim('['):
			limit := maxNodes
			if manifest && field == "assets" {
				limit = maxPortableAssets
			}
			for i := 0; d.More(); i++ {
				if !manifest && field == "content" {
					nodes++
				}
				if nodes > maxNodes || i >= limit || !value(field, depth+1) {
					return false
				}
			}
		default:
			return true
		}
		_, err = d.Token()
		return err == nil
	}
	if !value("", 0) {
		return false
	}
	_, err := d.Token()
	return err == io.EOF
}

func validPortableOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || len(u.Hostname()) > 253 ||
		portableOrigin(u) != origin || strings.HasSuffix(u.Host, ":") {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || strconv.FormatUint(n, 10) != port {
			return false
		}
	}
	return true
}

func readPortableManifest(ctx context.Context, files map[string]*zip.File, maxUpload int64) (portableManifest, error) {
	var m portableManifest
	raw, err := portableJSON(ctx, files["manifest.json"])
	if err != nil {
		return m, err
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&m) != nil || m.Format != "new-level-document" || m.Version != 1 || strings.TrimSpace(m.Title) == "" ||
		m.PageID != "" && !validUUID(m.PageID) || m.Origin != "" && !validPortableOrigin(m.Origin) ||
		m.Warnings == nil || m.ExternalLinks == nil || m.Assets == nil || len(m.Assets) > maxPortableAssets || len(m.Assets) != len(files)-4 {
		return m, fail(400, "图文包清单格式不支持。")
	}
	seen := map[string]bool{}
	for _, a := range m.Assets {
		f := files[a.Path]
		if !validUUID(a.ID) || seen[a.ID] || !assetType.MatchString(a.MIME) || a.Path != "assets/"+a.ID+"."+assetExtension(a.MIME) ||
			a.Name == "" || strings.ContainsAny(a.Name, "/\\\x00\r\n") || utf8.RuneCountInString(a.Name) > 240 ||
			f == nil || int64(f.UncompressedSize64) != a.Size || !backupHashPattern.MatchString(a.SHA256) {
			return m, fail(400, "附件路径、格式或清单无效。")
		}
		if a.Size > maxUpload {
			return m, fail(413, "文件超过大小限制")
		}
		seen[a.ID] = true
	}
	return m, nil
}

// The caller owns stageDir and removes it on every exit, including failed
// validation. Only verified files referenced by the copied document escape.
func readPortable(ctx context.Context, file *os.File, size int64, stageDir string, maxUpload int64, origin string) (document, []stagedAsset, error) {
	if err := ctx.Err(); err != nil {
		return document{}, nil, err
	}
	files, err := portableDirectory(file, size)
	if err != nil {
		return document{}, nil, err
	}
	m, err := readPortableManifest(ctx, files, maxUpload)
	if err != nil {
		return document{}, nil, err
	}
	raw, err := portableJSON(ctx, files["document.json"])
	if err != nil {
		return document{}, nil, err
	}
	if fmt.Sprintf("%x", sha256.Sum256(raw)) != m.DocumentSHA256 {
		return document{}, nil, fail(400, "正文 SHA-256 校验失败。")
	}
	assets := make([]stagedAsset, 0, len(m.Assets))
	byID := make(map[string]stagedAsset, len(m.Assets))
	for _, a := range m.Assets {
		if err := ctx.Err(); err != nil {
			return document{}, nil, err
		}
		src, err := files[a.Path].Open()
		if err != nil {
			return document{}, nil, fail(400, "图文包附件无法读取。")
		}
		out, err := stageAsset(ctx, stageDir, src, a.Name, a.MIME, maxUpload, nil)
		src.Close()
		if errors.Is(err, zip.ErrChecksum) || errors.Is(err, zip.ErrFormat) || errors.Is(err, io.ErrUnexpectedEOF) {
			return document{}, nil, fail(400, "图文包附件损坏。")
		}
		if err != nil {
			return document{}, nil, err
		}
		if out.Size != a.Size || out.SHA256 != a.SHA256 {
			return document{}, nil, fail(400, "附件完整性校验失败。")
		}
		// Older writers allowed both letter cases of the same UUID. Check
		// every entry before folding equivalent references into one upload.
		key := strings.ToLower(a.ID)
		if previous, ok := byID[key]; ok {
			if previous.SHA256 != out.SHA256 || previous.MIME != out.MIME {
				return document{}, nil, fail(400, "同一附件 ID 对应不同的文件。")
			}
			continue
		}
		assets = append(assets, out)
		byID[key] = out
	}
	doc, err := duplicateDocument(raw, m.PageID, cmp.Or(m.Origin, origin), origin, byID)
	if err != nil {
		return document{}, nil, err
	}
	if err := ctx.Err(); err != nil {
		return document{}, nil, err
	}
	return doc, assets, nil
}
