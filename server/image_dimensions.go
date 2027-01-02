package server

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
)

// imageDimensions returns a layout hint for a staged upload. It does not
// validate compressed pixels. Leave uncertain formats to the browser.
func imageDimensions(f io.ReaderAt, size int64, kind string) (width, height int) {
	var trailer string
	var decode func(io.Reader) (image.Config, error)
	switch kind {
	case "image/png":
		trailer, decode = "\x00\x00\x00\x00IEND\xaeB\x60\x82", png.DecodeConfig
	case "image/jpeg":
		trailer, decode = "\xff\xd9", jpeg.DecodeConfig
	case "image/gif":
		trailer, decode = "\x00\x3b", gif.DecodeConfig // block terminator and trailer
	default:
		return 0, 0
	}
	end := size - int64(len(trailer))
	if end < 28 {
		return 0, 0
	}
	var tail [12]byte
	if _, err := f.ReadAt(tail[:len(trailer)], end); err != nil || string(tail[:len(trailer)]) != trailer {
		return 0, 0
	}
	head := make([]byte, min(end, 4096))
	if _, err := f.ReadAt(head, 0); err != nil {
		return 0, 0
	}
	cfg, err := decode(bytes.NewReader(head))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > 32768 || cfg.Height > 32768 || cfg.Width*cfg.Height > 64<<20 {
		return 0, 0
	}
	if kind == "image/jpeg" && !plainJPEG(head) || kind == "image/png" && !plainPNG(f, head, end) {
		return 0, 0
	}
	return cfg.Width, cfg.Height
}

// Stop at the first scan. APP1 can carry an orientation that swaps the axes.
func plainJPEG(header []byte) bool {
	for off := 2; off+4 <= len(header) && header[off] == 0xff; {
		n := int(binary.BigEndian.Uint16(header[off+2:]))
		if n < 2 || off+2+n > len(header) || header[off+1] == 0xe1 {
			return false
		}
		if header[off+1] == 0xda {
			return true
		}
		off += 2 + n
	}
	return false
}

// DecodeConfig can stop at IHDR. Skip payloads to check for orientation
// metadata even after IDAT, with a hard limit on chunk count and bytes read.
func plainPNG(f io.ReaderAt, head []byte, end int64) bool {
	var chunk [8]byte
	hasData := false
	off := int64(33)
	for n := 0; n < 128 && off+12 <= end; n++ {
		if off+8 <= int64(len(head)) {
			copy(chunk[:], head[off:off+8])
		} else if _, err := f.ReadAt(chunk[:], off); err != nil {
			return false
		}
		size := int64(binary.BigEndian.Uint32(chunk[:4]))
		switch string(chunk[4:]) {
		case "eXIf", "acTL", "IEND", "IHDR":
			return false
		case "IDAT":
			hasData = hasData || size > 0
		}
		off += 12 + size
	}
	return hasData && off == end
}
