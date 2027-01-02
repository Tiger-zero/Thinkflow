package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

const markdownImportPath = "/api/pages/import.md"

type importForm struct {
	title, hash string
	size        int64
	preview     *markdownPreview
}

// The request path, never a client-supplied filename, selects the format.
// Hash the original bytes independently of field order and multipart framing.
func receiveImport(r *http.Request, dst io.Writer) (importForm, error) {
	var form importForm
	mr, err := r.MultipartReader()
	if err != nil {
		return form, fail(400, "请选择导入文件")
	}
	markdown := r.URL.Path == markdownImportPath
	limit := int64(maxPortableSize)
	if markdown {
		limit = maxMarkdownSize
	}
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			var max *http.MaxBytesError
			if errors.As(err, &max) {
				return form, err
			}
			return form, fail(400, "导入请求不完整")
		}
		switch {
		case part.FormName() == "title" && part.FileName() == "" && form.title == "":
			b, err := io.ReadAll(io.LimitReader(part, 1201))
			if err != nil {
				return form, err
			}
			if len(b) > 1200 || !utf8.Valid(b) {
				return form, fail(400, "无效的页名")
			}
			form.title, err = pageTitle(string(b))
			if err != nil {
				return form, err
			}
		case part.FormName() == "file" && part.FileName() != "" && form.hash == "":
			h := sha256.New()
			form.size, err = io.Copy(io.MultiWriter(dst, h), io.LimitReader(stagedReader{r.Context(), part}, limit+1))
			if err != nil {
				return form, err
			}
			if form.size > limit {
				if markdown {
					return form, fail(413, "Markdown 超过 8 MiB。")
				}
				return form, fail(413, "图文包超过 128 MiB。")
			}
			form.hash = hex.EncodeToString(h.Sum(nil))
		case markdown && part.FormName() == "preview" && part.FileName() == "" && form.preview == nil:
			const maxPreview = 16 << 10
			b, err := io.ReadAll(io.LimitReader(part, maxPreview+1))
			if err != nil {
				return form, err
			}
			var p markdownPreview
			if len(b) > maxPreview || !utf8.Valid(b) || json.Unmarshal(b, &p) != nil || p.Blocks < 1 || p.Warnings == nil || utf8.RuneCountInString(p.Excerpt) > 180 {
				return form, fail(400, "无效的导入预览")
			}
			form.preview = &p
		default:
			return form, fail(400, "导入请求字段重复或不支持")
		}
	}
	if form.title == "" || form.hash == "" {
		return form, fail(400, "请选择文件并填写页名")
	}
	return form, nil
}

func (a *App) importPage(w http.ResponseWriter, r *http.Request) error {
	if err := checkWorkspace(r, a.db); err != nil {
		return err
	}
	c, err := newCreation(r, "import", true)
	if err != nil {
		return err
	}
	select {
	case a.imports <- struct{}{}:
		defer func() { <-a.imports }()
	default:
		return fail(429, "正在导入其他文档，请稍后重试。")
	}
	// ZIP needs random access and disk staging. Markdown has a smaller
	// input budget, needs no temporary files and never creates assets.
	var source bytes.Buffer
	var stage *assetStage
	var file *os.File
	var dst io.Writer = &source
	markdown := r.URL.Path == markdownImportPath
	if !markdown {
		stage, err = a.newStage()
		if err != nil {
			return err
		}
		defer stage.close()
		file, err = os.CreateTemp(stage.dir, "package-*")
		if err != nil {
			return err
		}
		defer file.Close()
		dst = file
	}
	form, err := receiveImport(r, dst)
	if errors.Is(err, io.ErrUnexpectedEOF) {
		return fail(400, "导入请求不完整")
	}
	if err != nil {
		return err
	}
	// Keep the v1 ZIP fingerprint stable. A changed preview is not a new
	// operation: only the title and file determine what will be imported.
	if markdown {
		err = c.fingerprint("markdown", form.title, form.hash)
	} else {
		err = c.fingerprint(form.title, form.hash)
	}
	if err != nil {
		return err
	}
	// A concurrent first submission is still serialized by claim in writeCreatedPage.
	ctx := r.Context()
	if err = c.lookup(ctx, a.db); err == nil {
		return c.pageResult(w)
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if markdown {
		doc, preview, err := parseMarkdown(ctx, source.Bytes())
		if err != nil {
			return err
		}
		if form.preview != nil && !preview.matches(*form.preview) {
			return respond(w, http.StatusConflict, M{"message": "服务器解析结果与本机预览有差异，请核对更新后的预览再确认导入。", "preview": preview})
		}
		return a.writeCreatedPage(w, r, c, form.title, nil, doc, nil, nil)
	}
	origin, err := a.documentOrigin(r)
	if err != nil {
		return err
	}
	doc, files, err := readPortable(ctx, file, form.size, stage.dir, a.maxUpload, origin)
	if err != nil {
		return err
	}
	return a.writeCreatedPage(w, r, c, form.title, nil, doc, stage, files)
}
