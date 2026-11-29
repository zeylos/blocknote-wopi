package docsfile

import (
	"encoding/binary"
	"errors"
)

const (
	// MaxImageSide is the largest width and the largest height of a stored image, in pixels.
	MaxImageSide = 16384
	// DefaultMaxImagePixels is the default largest count of pixels of a stored image.
	DefaultMaxImagePixels = 50_000_000
)

var (
	// ErrImageType means that the bytes are not a PNG, JPEG, GIF, or WebP image, or that
	// the header of the image gives no size.
	ErrImageType = errors.New("docsfile: the bytes are not a readable PNG, JPEG, GIF, or WebP image")
	// ErrImageDimensions means that the image is above the limits of its pixel size.
	ErrImageDimensions = errors.New("docsfile: the image is above the pixel limits")
)

// Inspect finds the type of an image and checks its pixel size against MaxImageSide
// and maxPixels. A value of maxPixels that is not positive means DefaultMaxImagePixels.
// It reads only the headers and never decodes image data. It does not allocate.
// It returns ErrImageType or ErrImageDimensions.
func Inspect(data []byte, maxPixels int64) (ImageType, error) {
	typ, ok := Sniff(data)
	if !ok {
		return ImageType{}, ErrImageType
	}
	var w, h int64
	switch typ {
	case typePNG:
		w, h = pngSize(data)
	case typeJPEG:
		w, h = jpegSize(data)
	case typeGIF:
		w, h = gifSize(data)
	case typeWebP:
		w, h = webpSize(data)
	}
	if w <= 0 || h <= 0 {
		return ImageType{}, ErrImageType
	}
	if maxPixels <= 0 {
		maxPixels = DefaultMaxImagePixels
	}
	if w > MaxImageSide || h > MaxImageSide || w*h > maxPixels {
		return ImageType{}, ErrImageDimensions
	}
	return typ, nil
}

// Each size function returns 0, 0 when the header gives no size. Sniff has checked the signature.

// pngSize reads the IHDR chunk, which Sniff requires at the first place.
func pngSize(b []byte) (w, h int64) {
	if binary.BigEndian.Uint32(b[8:]) != 13 {
		return 0, 0
	}
	return int64(binary.BigEndian.Uint32(b[16:])), int64(binary.BigEndian.Uint32(b[20:]))
}

// jpegSize walks the marker segments up to the first start-of-frame marker. Each step
// moves at least one byte, so the work is linear in len(b). It never enters the data of a
// segment, so a thumbnail inside an APP segment does not count.
func jpegSize(b []byte) (w, h int64) {
	for i := 2; ; {
		m, next, ok := jpegMarker(b, i)
		if !ok {
			return 0, 0
		}
		i = next
		switch {
		case m == 0x00:
			continue
		case m == 0x01 || (m >= 0xD0 && m <= 0xD8):
			continue
		case m == 0xD9 || m == 0xDA:
			return 0, 0
		}
		if i+2 > len(b) {
			return 0, 0
		}
		n := int(binary.BigEndian.Uint16(b[i:]))
		if n < 2 {
			return 0, 0
		}
		if isJPEGFrame(m) {
			if n < 8 || i+7 > len(b) {
				return 0, 0
			}
			return int64(binary.BigEndian.Uint16(b[i+5:])), int64(binary.BigEndian.Uint16(b[i+3:]))
		}
		i += n
	}
}

// jpegMarker returns the next marker code and the index after it. It is as next_marker of libjpeg and the Go decoder: skip bytes that are not 0xFF, then the fill bytes.
func jpegMarker(b []byte, i int) (m byte, next int, ok bool) {
	for i < len(b) && b[i] != 0xFF {
		i++
	}
	for i < len(b) && b[i] == 0xFF {
		i++
	}
	if i >= len(b) {
		return 0, i, false
	}
	return b[i], i + 1, true
}

func isJPEGFrame(m byte) bool {
	return m >= 0xC0 && m <= 0xCF && m != 0xC4 && m != 0xC8 && m != 0xCC
}

// gifSize returns the size of the smallest rectangle that holds the logical screen and
// each frame, because a browser makes the canvas as large as the largest frame. The scan
// skips the data of the frames and moves at least one byte for each step. A cut or an
// unknown block ends the scan, as it ends the decoding.
func gifSize(b []byte) (w, h int64) {
	if len(b) < 13 {
		return 0, 0
	}
	le := binary.LittleEndian
	w, h = int64(le.Uint16(b[6:])), int64(le.Uint16(b[8:]))
	if w == 0 || h == 0 {
		return 0, 0
	}
	i := 13 + gifTableSize(b[10])
	for i < len(b) {
		switch b[i] {
		case 0x21:
			i = gifSkipBlocks(b, i+2)
		case 0x2C:
			if i+10 > len(b) {
				return w, h
			}
			w = max(w, int64(le.Uint16(b[i+1:]))+int64(le.Uint16(b[i+5:])))
			h = max(h, int64(le.Uint16(b[i+3:]))+int64(le.Uint16(b[i+7:])))
			i = gifSkipBlocks(b, i+10+gifTableSize(b[i+9])+1)
		default:
			return w, h
		}
	}
	return w, h
}

// gifTableSize returns the size of the color table that a packed byte declares.
func gifTableSize(packed byte) int {
	if packed&0x80 == 0 {
		return 0
	}
	return 3 << (packed&7 + 1)
}

// gifSkipBlocks returns the index after the data sub-blocks that start at b[i].
func gifSkipBlocks(b []byte, i int) int {
	for i < len(b) {
		n := int(b[i])
		i += 1 + n
		if n == 0 {
			break
		}
	}
	return min(i, len(b))
}

// webpSize reads the RIFF container as libwebp does: it trusts the RIFF size only to cut
// the data, and each chunk must fit in the data. The first chunk must be VP8, VP8L, or VP8X.
// A VP8X file can have more image chunks and animation frames, and the result covers
// the canvas and each of them. It does not count the frames.
func webpSize(b []byte) (w, h int64) {
	if len(b) < 20 {
		return 0, 0
	}
	if end := int64(binary.LittleEndian.Uint32(b[4:])) + 8; end < int64(len(b)) {
		b = b[:end]
	}
	for pos, n := 12, 0; pos+8 <= len(b); n++ {
		size := int64(binary.LittleEndian.Uint32(b[pos+4:]))
		if size > int64(len(b)-pos-8) {
			break
		}
		payload := b[pos+8 : pos+8+int(size)]
		tag := string(b[pos : pos+4])
		cw, ch, known := webpChunkSize(tag, payload, n)
		if n == 0 && !known {
			return 0, 0
		}
		if known {
			if cw == 0 || ch == 0 {
				return 0, 0
			}
			w, h = max(w, cw), max(h, ch)
		}
		if n == 0 && tag != "VP8X" {
			break
		}
		pos += 8 + int(size) + int(size&1)
	}
	return w, h
}

// webpChunkSize reads the size of a chunk that has a known tag. An ANMF chunk counts only after the first chunk.
func webpChunkSize(tag string, payload []byte, n int) (w, h int64, known bool) {
	switch {
	case tag == "VP8 ":
		w, h = vp8Size(payload)
	case tag == "VP8L":
		w, h = vp8lSize(payload)
	case tag == "VP8X":
		w, h = vp8xSize(payload)
	case tag == "ANMF" && n > 0:
		w, h = anmfSize(payload)
	default:
		return 0, 0, false
	}
	return w, h, true
}

// vp8Size reads the frame header of a lossy key frame.
func vp8Size(p []byte) (w, h int64) {
	if len(p) < 10 || p[0]&1 != 0 || p[3] != 0x9D || p[4] != 0x01 || p[5] != 0x2A {
		return 0, 0
	}
	return int64(binary.LittleEndian.Uint16(p[6:]) & 0x3FFF), int64(binary.LittleEndian.Uint16(p[8:]) & 0x3FFF)
}

// vp8lSize reads the header of a lossless image: a signature byte, two 14-bit sizes minus one, and a version of 0.
func vp8lSize(p []byte) (w, h int64) {
	if len(p) < 5 || p[0] != 0x2F {
		return 0, 0
	}
	bits := binary.LittleEndian.Uint32(p[1:])
	if bits>>29 != 0 {
		return 0, 0
	}
	return int64(bits&0x3FFF) + 1, int64(bits>>14&0x3FFF) + 1
}

// vp8xSize reads the canvas size, two 24-bit values minus one.
func vp8xSize(p []byte) (w, h int64) {
	if len(p) < 10 {
		return 0, 0
	}
	return int64(le24(p[4:])) + 1, int64(le24(p[7:])) + 1
}

// anmfSize returns the right and bottom edges of an animation frame: the offsets count two pixels.
func anmfSize(p []byte) (w, h int64) {
	if len(p) < 16 {
		return 0, 0
	}
	return int64(le24(p[0:]))*2 + int64(le24(p[6:])) + 1, int64(le24(p[3:]))*2 + int64(le24(p[9:])) + 1
}

func le24(p []byte) uint32 { return uint32(p[0]) | uint32(p[1])<<8 | uint32(p[2])<<16 }
