package server

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"image"
	"image/color/palette"
	"image/gif"
	"image/jpeg"
	"image/png"
	"maps"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"testing"
)

func dimensionSample(t testing.TB, kind string, w, h int) []byte {
	t.Helper()
	var b bytes.Buffer
	im := image.NewPaletted(image.Rect(0, 0, w, h), palette.Plan9)
	for i := range im.Pix {
		im.Pix[i] = byte(i * i >> 9)
	}
	var err error
	switch kind {
	case "image/png":
		err = png.Encode(&b, im)
	case "image/jpeg":
		err = jpeg.Encode(&b, im, nil)
	case "image/gif":
		err = gif.Encode(&b, im, nil)
	}
	if err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestImageDimensions(t *testing.T) {
	for _, kind := range []string{"image/jpeg", "image/png", "image/gif"} {
		t.Run(kind, func(t *testing.T) {
			b := dimensionSample(t, kind, 37, 23)
			if w, h := imageDimensions(bytes.NewReader(b), int64(len(b)), kind); w != 37 || h != 23 {
				t.Fatalf("got %d x %d", w, h)
			}
			for i := 0; i < len(b); i++ {
				if w, h := imageDimensions(bytes.NewReader(b[:i]), int64(i), kind); w != 0 || h != 0 {
					t.Fatalf("prefix %d returned dimensions", i)
				}
			}
		})
	}
}

func TestImageDimensionFallback(t *testing.T) {
	p := dimensionSample(t, "image/png", 37, 23)
	j := dimensionSample(t, "image/jpeg", 37, 23)
	// Recompute the CRC so DecodeConfig sees a valid but oversized IHDR.
	large := bytes.Clone(p)
	binary.BigEndian.PutUint32(large[16:], 1<<26)
	binary.BigEndian.PutUint32(large[29:], crc32.ChecksumIEEE(large[12:29]))
	exif := []byte("\x00\x00\x00\x04eXIfMM\x00*")
	exif = binary.BigEndian.AppendUint32(exif, crc32.ChecksumIEEE(exif[4:]))
	for _, tc := range []struct {
		name, kind string
		data       []byte
	}{
		{"wrong MIME", "image/jpeg", p},
		{"unsupported", "image/webp", j},
		{"large dimensions", "image/png", large},
		{"PNG eXIf", "image/png", bytes.Join([][]byte{p[:33], exif, p[33:]}, nil)},
		{"late eXIf", "image/png", bytes.Join([][]byte{p[:len(p)-12], exif, p[len(p)-12:]}, nil)},
		{"JPEG APP1", "image/jpeg", bytes.Join([][]byte{j[:2], []byte("\xff\xe1\x00\x08Exif\x00\x00"), j[2:]}, nil)},
		{"long header", "image/jpeg", bytes.Join([][]byte{j[:2], []byte("\xff\xfe\x20\x02"), make([]byte, 8192), j[2:]}, nil)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if w, h := imageDimensions(bytes.NewReader(tc.data), int64(len(tc.data)), tc.kind); w != 0 || h != 0 {
				t.Fatalf("got %d x %d", w, h)
			}
		})
	}
}

type dimensionReader struct {
	*bytes.Reader
	read int
}

func (r *dimensionReader) ReadAt(p []byte, off int64) (int, error) {
	r.read += len(p)
	return r.Reader.ReadAt(p, off)
}

func TestImageDimensionReadLimit(t *testing.T) {
	p := dimensionSample(t, "image/png", 600, 400)
	end := len(p) - 12
	chunk := []byte("\x00\x00\x00\x01teSt0")
	chunk = binary.BigEndian.AppendUint32(chunk, crc32.ChecksumIEEE(chunk[4:]))
	for _, n := range []int{0, 2048} {
		file := bytes.Join([][]byte{p[:end], bytes.Repeat(chunk, n), p[end:]}, nil)
		r := &dimensionReader{Reader: bytes.NewReader(file)}
		w, h := imageDimensions(r, r.Size(), "image/png")
		if n == 0 && (w != 600 || h != 400) || n != 0 && (w != 0 || h != 0) || r.read > 4096+12+8*128 {
			t.Fatalf("%d extra chunks: %d x %d, read %d bytes", n, w, h, r.read)
		}
	}
}

func BenchmarkImageDimensions(b *testing.B) {
	for _, kind := range []string{"image/jpeg", "image/png", "image/gif"} {
		b.Run(kind, func(b *testing.B) {
			data := dimensionSample(b, kind, 1920, 1080)
			b.ReportAllocs()
			for b.Loop() {
				if w, h := imageDimensions(bytes.NewReader(data), int64(len(data)), kind); w != 1920 || h != 1080 {
					b.Fatal(w, h)
				}
			}
		})
	}
}

func TestImageUploadDimensions(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	a.registerAssets(c.mux)
	upload := func(file []byte, key string) *httptest.ResponseRecorder {
		t.Helper()
		var body bytes.Buffer
		form := multipart.NewWriter(&body)
		part, err := form.CreatePart(textproto.MIMEHeader{
			"Content-Disposition": {`form-data; name="file"; filename="image.png"`},
			"Content-Type":        {"image/png"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = part.Write(file); err != nil {
			t.Fatal(err)
		}
		if err = form.Close(); err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/api/assets", &body)
		req.Header.Set("Content-Type", form.FormDataContentType())
		req.Header.Set("Idempotency-Key", key)
		req.AddCookie(c.cookie)
		w := httptest.NewRecorder()
		c.mux.ServeHTTP(w, req)
		return w
	}

	file := dimensionSample(t, "image/png", 600, 400)
	w := upload(file, "first")
	id := createdID(t, w)
	replay := upload(file, "first")
	if createdID(t, replay) != id || !bytes.Equal(replay.Body.Bytes(), w.Body.Bytes()) {
		t.Fatal("retry changed asset or dimensions")
	}
	want := M{"id": id, "name": "image.png", "mime": "image/png", "width": float64(600), "height": float64(400)}
	if !maps.Equal(parsePageResult[M](t, w.Body.Bytes()), want) {
		t.Fatal(w.Body.String())
	}
	if !bytes.Equal(c.call(t, "GET", "assets/"+id, nil, 200), file) {
		t.Fatal("original changed")
	}
	if upload(file[:33], "first").Code != http.StatusConflict {
		t.Fatal("changed bytes reused the request key")
	}
	// Incomplete files keep the existing upload contract, without a size hint.
	w = upload(file[:len(file)-1], "truncated")
	want["id"] = createdID(t, w)
	delete(want, "width")
	delete(want, "height")
	if !maps.Equal(parsePageResult[M](t, w.Body.Bytes()), want) {
		t.Fatal(w.Body.String())
	}
	// Keep the pixels identical across the former cutoff and the write buffer
	// boundary. A private ancillary chunk pads the PNG to the exact size.
	small := dimensionSample(t, "image/png", 37, 23)
	for _, size := range []int{len(small), 8191, 8192, 8193, 32767, 32768, 32769} {
		p := small
		if size > len(small) {
			chunk := make([]byte, size-len(small))
			binary.BigEndian.PutUint32(chunk, uint32(len(chunk)-12))
			copy(chunk[4:], "teSt")
			binary.BigEndian.PutUint32(chunk[len(chunk)-4:], crc32.ChecksumIEEE(chunk[4:len(chunk)-4]))
			end := len(small) - 12
			p = bytes.Join([][]byte{small[:end], chunk, small[end:]}, nil)
		}
		key := fmt.Sprintf("png-%d", size)
		w = upload(p, key)
		id := createdID(t, w)
		want["id"], want["width"], want["height"] = id, float64(37), float64(23)
		if !maps.Equal(parsePageResult[M](t, w.Body.Bytes()), want) {
			t.Fatalf("%d bytes: %s", size, w.Body)
		}
		if createdID(t, upload(p, key)) != id || !bytes.Equal(c.call(t, "GET", "assets/"+id, nil, 200), p) {
			t.Fatalf("%d bytes: replay or original changed", size)
		}
	}
	// A high-resolution image can be smaller on disk than a thumbnail.
	var solid bytes.Buffer
	if err := png.Encode(&solid, image.NewGray(image.Rect(0, 0, 2560, 1440))); err != nil {
		t.Fatal(err)
	}
	if solid.Len() >= 8<<10 {
		t.Fatalf("expected a highly compressed fixture, got %d bytes", solid.Len())
	}
	w = upload(solid.Bytes(), "solid")
	want["id"], want["width"], want["height"] = createdID(t, w), float64(2560), float64(1440)
	if !maps.Equal(parsePageResult[M](t, w.Body.Bytes()), want) {
		t.Fatal(w.Body.String())
	}
	assertCreationCounts(t, a, [5]int{0, 0, 10, 0, 10})
}
