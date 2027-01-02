package server

import (
	"bytes"
	"context"
	"errors"
	"io"
	"testing"
	"testing/iotest"
)

type assetWriter struct {
	bytes.Buffer
	writes int
	failOn int
	err    error
}

func (w *assetWriter) Write(p []byte) (int, error) {
	w.writes++
	if w.writes == w.failOn {
		return 0, w.err
	}
	return w.Buffer.Write(p)
}

func TestCopyAsset(t *testing.T) {
	// Use the same reader and writer interfaces as staging. In particular,
	// bytes.Reader.WriteTo and bytes.Buffer.ReadFrom must not bypass buffering.
	data := bytes.Repeat([]byte("a"), (32<<10)+1)
	copyTo := func(w *assetWriter, src io.Reader) (int64, error) {
		return copyAsset(io.MultiWriter(w, io.Discard), io.LimitReader(src, int64(len(data))+1))
	}
	dst := &assetWriter{}
	n, err := copyTo(dst, iotest.OneByteReader(bytes.NewReader(data)))
	if err != nil || n != int64(len(data)) || !bytes.Equal(dst.Bytes(), data) || dst.writes != 2 {
		t.Fatalf("n=%d writes=%d err=%v", n, dst.writes, err)
	}
	for _, tc := range []struct {
		name string
		dst  *assetWriter
		want error
	}{
		{"full block", &assetWriter{failOn: 1, err: io.ErrClosedPipe}, io.ErrClosedPipe},
		{"last flush", &assetWriter{failOn: 2, err: io.ErrClosedPipe}, io.ErrClosedPipe},
		{"short write", &assetWriter{failOn: 2}, io.ErrShortWrite},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := copyTo(tc.dst, bytes.NewReader(data)); !errors.Is(err, tc.want) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
		})
	}
	for _, want := range []error{io.ErrUnexpectedEOF, context.Canceled} {
		src := io.MultiReader(bytes.NewReader(data), iotest.ErrReader(want))
		if _, err := copyTo(&assetWriter{}, src); !errors.Is(err, want) {
			t.Fatalf("got %v, want %v", err, want)
		}
	}
}
