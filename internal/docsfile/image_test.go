package docsfile

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"testing"
	"time"
)

func pngSized(w, h uint32) []byte {
	b := pngBytes(8)
	binary.BigEndian.PutUint32(b[16:], w)
	binary.BigEndian.PutUint32(b[20:], h)
	return b
}

func le32(n uint32) []byte { return binary.LittleEndian.AppendUint32(nil, n) }

func le24b(n uint32) []byte { return []byte{byte(n), byte(n >> 8), byte(n >> 16)} }

func riff(chunks ...[]byte) []byte {
	body := []byte("WEBP")
	for _, c := range chunks {
		body = append(body, c...)
	}
	return append(append([]byte("RIFF"), le32(uint32(len(body)))...), body...)
}

func chunk(tag string, payload []byte) []byte {
	c := append([]byte(tag), le32(uint32(len(payload)))...)
	c = append(c, payload...)
	if len(payload)%2 == 1 {
		c = append(c, 0)
	}
	return c
}

func vp8Chunk(w, h uint16) []byte {
	p := []byte{0x10, 0x02, 0x00, 0x9D, 0x01, 0x2A}
	p = binary.LittleEndian.AppendUint16(p, w)
	p = binary.LittleEndian.AppendUint16(p, h)
	return chunk("VP8 ", append(p, 0, 0, 0, 0))
}

func vp8lChunk(w, h uint32) []byte {
	p := append([]byte{0x2F}, le32((w-1)|(h-1)<<14)...)
	return chunk("VP8L", append(p, 0, 0))
}

func vp8xChunk(flags byte, w, h uint32) []byte {
	p := append([]byte{flags, 0, 0, 0}, le24b(w-1)...)
	return chunk("VP8X", append(p, le24b(h-1)...))
}

func anmfChunk(x, y, w, h uint32) []byte {
	p := append(le24b(x/2), le24b(y/2)...)
	p = append(p, le24b(w-1)...)
	p = append(p, le24b(h-1)...)
	p = append(p, 0, 0, 0, 0)
	return chunk("ANMF", p)
}

const animatedFlag = 0x02

func jpegWithFrame(w, h uint16, before ...[]byte) []byte {
	b := []byte{0xFF, 0xD8}
	for _, x := range before {
		b = append(b, x...)
	}
	b = append(b, 0xFF, 0xC0, 0x00, 0x11, 0x08)
	b = binary.BigEndian.AppendUint16(b, h)
	b = binary.BigEndian.AppendUint16(b, w)
	return append(b, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xFF, 0xDA, 0, 0)
}

func segment(marker byte, n int) []byte {
	return append([]byte{0xFF, marker, byte(n >> 8), byte(n)}, make([]byte, n-2)...)
}

func gifWith(sw, sh uint16, frames ...[4]uint16) []byte {
	b := []byte("GIF89a")
	b = binary.LittleEndian.AppendUint16(b, sw)
	b = binary.LittleEndian.AppendUint16(b, sh)
	b = append(b, 0x80, 0, 0, 0, 0, 0, 255, 255, 255)
	for _, f := range frames {
		b = append(b, 0x21, 0xF9, 4, 0, 10, 0, 0, 0)
		b = append(b, 0x2C)
		for _, v := range f {
			b = binary.LittleEndian.AppendUint16(b, v)
		}
		b = append(b, 0, 2, 2, 0x44, 0x01, 0)
	}
	return append(b, 0x3B)
}

func encodedImages(t testing.TB) map[string][]byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 37, 19))
	for x := range 37 {
		img.Set(x, 3, color.RGBA{200, 10, 10, 255})
	}
	var p, j, g bytes.Buffer
	if err := png.Encode(&p, img); err != nil {
		t.Fatal(err)
	}
	if err := jpeg.Encode(&j, img, nil); err != nil {
		t.Fatal(err)
	}
	pal := image.NewPaletted(image.Rect(0, 0, 37, 19), color.Palette{color.Black, color.White})
	if err := gif.EncodeAll(&g, &gif.GIF{Image: []*image.Paletted{pal, pal}, Delay: []int{1, 1}}); err != nil {
		t.Fatal(err)
	}
	return map[string][]byte{"png": p.Bytes(), "jpg": j.Bytes(), "gif": g.Bytes()}
}

func sizeOf(typ ImageType, data []byte) (w, h int64) {
	switch typ {
	case typePNG:
		return pngSize(data)
	case typeJPEG:
		return jpegSize(data)
	case typeGIF:
		return gifSize(data)
	}
	return webpSize(data)
}

func TestInspectRealImages(t *testing.T) {
	for ext, data := range encodedImages(t) {
		cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
		if err != nil || cfg.Width != 37 || cfg.Height != 19 {
			t.Fatalf("%s: standard library gives %+v, %v", ext, cfg, err)
		}
		typ, err := Inspect(data, 0)
		if err != nil || typ.Ext != ext {
			t.Errorf("%s: Inspect() = %v, %v", ext, typ, err)
		}
		w, h := sizeOf(typ, data)
		if w != 37 || h != 19 {
			t.Errorf("%s: size = %d by %d, want 37 by 19", ext, w, h)
		}
	}
}

func TestWebPSizes(t *testing.T) {
	cases := []struct {
		name string
		data []byte
		w, h int64
	}{
		{"lossy", riff(vp8Chunk(320, 200)), 320, 200},
		{"lossy with 14 bits", riff(vp8Chunk(0x3FFF, 1)), 16383, 1},
		{"lossless", riff(vp8lChunk(16384, 3)), 16384, 3},
		{"extended still", riff(vp8xChunk(0, 640, 480), vp8lChunk(640, 480)), 640, 480},
		{"extended animated", riff(vp8xChunk(animatedFlag, 100, 50), chunk("ANIM", make([]byte, 6)), anmfChunk(0, 0, 100, 50), anmfChunk(10, 10, 20, 20)), 100, 50},
		{"odd chunk size", riff(vp8xChunk(0, 4, 4), chunk("EXIF", []byte("abc")), vp8lChunk(4, 4)), 4, 4},
	}
	for _, tc := range cases {
		w, h := webpSize(tc.data)
		if w != tc.w || h != tc.h {
			t.Errorf("%s: size = %d by %d, want %d by %d", tc.name, w, h, tc.w, tc.h)
		}
		if _, err := Inspect(tc.data, 0); err != nil {
			t.Errorf("%s: Inspect() = %v", tc.name, err)
		}
	}
}

func TestInspectLimits(t *testing.T) {
	huge := uint16(60000)
	cases := []struct {
		name string
		data []byte
		max  int64
		want error
	}{
		{"png zero width", pngSized(0, 10), 0, ErrImageType},
		{"png zero height", pngSized(10, 0), 0, ErrImageType},
		{"png 2^31", pngSized(1<<31, 1), 0, ErrImageDimensions},
		{"png 2^32-1", pngSized(1<<32-1, 1<<32-1), 0, ErrImageDimensions},
		{"png 20000 by 20000", pngSized(20000, 20000), 0, ErrImageDimensions},
		{"png at the side limit", pngSized(MaxImageSide, 1), 0, nil},
		{"png over the side limit", pngSized(MaxImageSide+1, 1), 0, ErrImageDimensions},
		{"png at the pixel limit", pngSized(10, 10), 100, nil},
		{"png over the pixel limit", pngSized(10, 11), 100, ErrImageDimensions},
		{"png at the default pixel limit", pngSized(MaxImageSide, 3051), 0, nil},
		{"png over the default pixel limit", pngSized(MaxImageSide, 3052), 0, ErrImageDimensions},
		{"png with a negative limit", pngSized(1, 1), -5, nil},
		{"png wrong IHDR length", func() []byte { b := pngSized(1, 1); b[11] = 12; return b }(), 0, ErrImageType},
		{"jpeg zero width", jpegWithFrame(0, 10), 0, ErrImageType},
		{"jpeg zero height", jpegWithFrame(10, 0), 0, ErrImageType},
		{"jpeg huge", jpegWithFrame(huge, huge), 0, ErrImageDimensions},
		{"jpeg at the limit", jpegWithFrame(10, 10), 100, nil},
		{"jpeg over the limit", jpegWithFrame(11, 10), 100, ErrImageDimensions},
		{"jpeg progressive", func() []byte { b := jpegWithFrame(8, 8); b[3] = 0xC2; return b }(), 0, nil},
		{"jpeg thumbnail in APP1 is skipped", jpegWithFrame(8, 8, append([]byte{0xFF, 0xE1, 0, 0x14}, jpegWithFrame(60000, 60000)[:18]...)), 0, nil},
		{"jpeg DHT is no frame", func() []byte { b := jpegWithFrame(8, 8); b[3] = 0xC4; return b }(), 0, ErrImageType},
		{"jpeg without frame", []byte{0xFF, 0xD8, 0xFF, 0xDA, 0, 2, 0, 0}, 0, ErrImageType},
		{"jpeg extraneous byte between segments", append([]byte{0xFF, 0xD8, 0xFF, 0xE0, 0, 4, 0, 0, 0x12}, jpegWithFrame(8, 8)[2:]...), 0, nil},
		{"jpeg extraneous zero bytes between segments", jpegWithFrame(8, 8, segment(0xE1, 4), []byte{0, 0, 0xFF, 0, 5}), 0, nil},
		{"jpeg extraneous bytes then fill bytes", jpegWithFrame(8, 8, segment(0xE1, 4), []byte{1, 2, 3, 0xFF, 0xFF}), 0, nil},
		{"jpeg extraneous bytes up to the end", []byte{0xFF, 0xD8, 0xFF, 0xE0, 0, 2, 1, 2, 3}, 0, ErrImageType},
		{"jpeg first frame counts", jpegWithFrame(8, 8, jpegWithFrame(60000, 60000)[2:21]), 0, ErrImageDimensions},
		{"gif zero screen", gifWith(0, 5), 0, ErrImageType},
		{"gif plain", gifWith(10, 10, [4]uint16{0, 0, 10, 10}), 100, nil},
		{"gif huge screen and tiny frame", gifWith(huge, huge, [4]uint16{0, 0, 1, 1}), 0, ErrImageDimensions},
		{"gif tiny screen and huge frame", gifWith(1, 1, [4]uint16{0, 0, huge, huge}), 0, ErrImageDimensions},
		{"gif frame moved out of the screen", gifWith(10, 10, [4]uint16{0, 0, 10, 10}, [4]uint16{60000, 0, 10, 10}), 0, ErrImageDimensions},
		{"gif frame past the screen by one", gifWith(10, 10, [4]uint16{1, 0, 10, 10}), 100, ErrImageDimensions},
		{"gif many frames", func() []byte {
			f := make([][4]uint16, 3000)
			for i := range f {
				f[i] = [4]uint16{0, 0, 2, 2}
			}
			return gifWith(2, 2, f...)
		}(), 0, nil},
		{"webp lossy zero", riff(vp8Chunk(0, 5)), 0, ErrImageType},
		{"webp lossy huge", riff(vp8Chunk(0x3FFF, 0x3FFF)), 0, ErrImageDimensions},
		{"webp lossless huge", riff(vp8lChunk(16384, 16384)), 0, ErrImageDimensions},
		{"webp canvas 2^24", riff(vp8xChunk(0, 1<<24, 1<<24), vp8lChunk(1, 1)), 0, ErrImageDimensions},
		{"webp animated flag with a huge canvas", riff(vp8xChunk(animatedFlag, 16384, 16384), anmfChunk(0, 0, 1, 1)), 0, ErrImageDimensions},
		{"webp canvas small and image large", riff(vp8xChunk(0, 1, 1), vp8lChunk(16384, 16384)), 0, ErrImageDimensions},
		{"webp frame outside the canvas", riff(vp8xChunk(animatedFlag, 10, 10), anmfChunk(0, 0, 10, 10), anmfChunk(100000, 0, 10, 10)), 0, ErrImageDimensions},
		{"webp lossy not a key frame", riff(chunk("VP8 ", []byte{0x11, 2, 0, 0x9D, 1, 0x2A, 1, 0, 1, 0, 0, 0})), 0, ErrImageType},
		{"webp lossy bad start code", riff(chunk("VP8 ", []byte{0x10, 2, 0, 0x9D, 1, 0x2B, 1, 0, 1, 0, 0, 0})), 0, ErrImageType},
		{"webp lossless bad signature", riff(chunk("VP8L", []byte{0x2E, 0, 0, 0, 0, 0})), 0, ErrImageType},
		{"webp lossless version 1", riff(chunk("VP8L", append([]byte{0x2F}, le32(1<<29)...))), 0, ErrImageType},
		{"webp first chunk unknown", riff(chunk("EXIF", []byte("abcd")), vp8Chunk(5, 5)), 0, ErrImageType},
		{"webp first chunk short", riff(chunk("VP8X", []byte{0, 0, 0, 0})), 0, ErrImageType},
		{"webp no chunk", riff(), 0, ErrImageType},
		{"webp chunk size lies high", func() []byte { b := riff(vp8Chunk(5, 5)); b[16] = 0xFF; return b }(), 0, ErrImageType},
		{"webp chunk size lies at 2^32-1", func() []byte { b := riff(vp8Chunk(5, 5)); copy(b[16:], le32(1<<32-1)); return b }(), 0, ErrImageType},
		{"webp riff size lies low", func() []byte { b := riff(vp8Chunk(5, 5)); copy(b[4:], le32(8)); return b }(), 0, ErrImageType},
		{"webp riff size lies high", func() []byte { b := riff(vp8Chunk(5, 5)); copy(b[4:], le32(1<<32-1)); return b }(), 0, nil},
		{"webp riff size cuts a later chunk", func() []byte {
			b := riff(vp8xChunk(animatedFlag, 10, 10), anmfChunk(0, 0, 100000, 10))
			copy(b[4:], le32(4+18))
			return b
		}(), 0, nil},
		{"svg", []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`), 0, ErrImageType},
		{"svg with a prolog", []byte(`<?xml version="1.0"?><!DOCTYPE svg><svg/>`), 0, ErrImageType},
		{"empty", nil, 0, ErrImageType},
	}
	for _, tc := range cases {
		if _, err := Inspect(tc.data, tc.max); !errors.Is(err, tc.want) {
			t.Errorf("%s: Inspect() error = %v, want %v", tc.name, err, tc.want)
		}
	}
}

func TestInspectCutAtEachByte(t *testing.T) {
	encoded := encodedImages(t)
	samples := []struct {
		name string
		data []byte
		need int
	}{
		{"png", encoded["png"], 33},
		{"png sized", pngSized(10, 10), 33},
		{"jpeg", encoded["jpg"], 0},
		{"jpeg synthetic", jpegWithFrame(10, 10), 11},
		{"gif", encoded["gif"], 13},
		{"webp lossy", riff(vp8Chunk(10, 10)), 12 + 8 + 10},
		{"webp lossless", riff(vp8lChunk(10, 10)), 12 + 8 + 5},
		{"webp extended", riff(vp8xChunk(0, 10, 10), vp8lChunk(10, 10)), 12 + 8 + 10},
	}
	for _, s := range samples {
		for n := range len(s.data) + 1 {
			cut := s.data[:n]
			_, err := Inspect(cut, 0)
			if n < s.need && err == nil {
				t.Errorf("%s cut at %d: Inspect() accepted a header that is too short", s.name, n)
			}
			if err != nil && !errors.Is(err, ErrImageType) {
				t.Errorf("%s cut at %d: error = %v", s.name, n, err)
			}
		}
	}
}

// hostileInputs returns the inputs with which the header readers do the most work.
func hostileInputs() map[string][]byte {
	const total = 8 << 20
	segments := bytes.Repeat(segment(0xE1, 0xFFFF), total/0xFFFF)
	tiny := bytes.Repeat([]byte{0xFF, 0xE1, 0x00, 0x02}, total/4)
	fill := bytes.Repeat([]byte{0xFF}, total)
	gifFrames := make([][4]uint16, 100000)
	for i := range gifFrames {
		gifFrames[i] = [4]uint16{0, 0, 1, 1}
	}
	gifNoFrame := append(gifWith(1, 1)[:len(gifWith(1, 1))-1], bytes.Repeat([]byte{0x21, 0xFF, 1, 0}, total/4)...)
	chunks := []byte{}
	for range total / 16 {
		chunks = append(chunks, chunk("JUNK", make([]byte, 8))...)
	}
	return map[string][]byte{
		"jpeg with 8 MiB of large segments":        jpegWithFrame(10, 10, segments),
		"jpeg with 2M tiny segments before no SOF": append([]byte{0xFF, 0xD8}, tiny...),
		"jpeg with 8 MiB of fill bytes":            append([]byte{0xFF, 0xD8}, fill...),
		"jpeg with 8 MiB of extraneous bytes":      append([]byte{0xFF, 0xD8, 0xFF}, make([]byte, total)...),
		"jpeg with 4M pairs 0xFF 0x00":             append([]byte{0xFF, 0xD8}, bytes.Repeat([]byte{0xFF, 0x00}, total/2)...),
		"gif with 100000 frames":                   gifWith(1, 1, gifFrames...),
		"gif with 2M extension blocks":             gifNoFrame,
		"png with a large tail":                    append(pngSized(5, 5), make([]byte, total)...),
		"webp extended with 500000 chunks":         riff(append(vp8xChunk(0, 1, 1), chunks...)),
		"webp extended with many animation frames": riff(vp8xChunk(animatedFlag, 4, 4), bytes.Repeat(anmfChunk(0, 0, 4, 4), 100000)),
	}
}

func TestInspectHostileInputsAreCheapAndAllocateNothing(t *testing.T) {
	for name, data := range hostileInputs() {
		if allocs := testing.AllocsPerRun(3, func() { _, _ = Inspect(data, 0) }); allocs != 0 {
			t.Errorf("%s: %v allocations, want 0", name, allocs)
		}
		start := time.Now()
		for range 3 {
			_, _ = Inspect(data, 0)
		}
		if per := time.Since(start) / 3; per > 2*time.Second {
			t.Errorf("%s: %v for %d bytes, want less than 2 s", name, per, len(data))
		}
	}
}

func TestReadKeepsSVGAndPixelBombsAndServesTheGoodImage(t *testing.T) {
	good := newAsset(t, pngSized(40, 30))
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`)
	bomb := pngSized(20000, 20000)
	archive := buildZip(t, goodEntries(
		tentry{name: "assets/" + good.ID + ".png", data: good.Data, method: zip.Store},
		tentry{name: "assets/" + AssetID(svg) + ".svg", data: svg},
		tentry{name: "assets/" + AssetID(bomb) + ".png", data: bomb},
		tentry{name: "assets/" + AssetID(jpegWithFrame(60000, 60000)) + ".jpg", data: jpegWithFrame(60000, 60000)},
		tentry{name: "assets/" + AssetID(gifWith(1, 1, [4]uint16{0, 0, 60000, 60000})) + ".gif", data: gifWith(1, 1, [4]uint16{0, 0, 60000, 60000})},
		tentry{name: "assets/" + AssetID(riff(vp8lChunk(16384, 16384))) + ".webp", data: riff(vp8lChunk(16384, 16384))},
	)...)
	doc, err := Read(archive, testLimits)
	if err != nil {
		t.Fatalf("Read() error = %v", err)
	}
	if string(doc.JSON) != goodDoc {
		t.Errorf("document = %s, want %s", doc.JSON, goodDoc)
	}
	if len(doc.Assets) != 6 {
		t.Fatalf("Read() returned %d assets, want 6", len(doc.Assets))
	}
	for _, a := range doc.Assets {
		if a.Kept == (a.ID == good.ID) {
			t.Errorf("asset %s: Kept = %v", a.ID, a.Kept)
		}
	}
}

func TestReadUsesTheConfiguredPixelLimit(t *testing.T) {
	a := newAsset(t, pngSized(10, 10))
	archive := buildZip(t, goodEntries(tentry{name: "assets/" + a.ID + ".png", data: a.Data, method: zip.Store})...)
	lim := testLimits
	lim.MaxImagePixels = 100
	if doc, err := Read(archive, lim); err != nil || len(doc.Assets) != 1 {
		t.Fatalf("at the limit: %d assets, error %v, want 1", len(doc.Assets), err)
	}
	lim.MaxImagePixels = 99
	if doc, err := Read(archive, lim); err != nil || len(doc.Assets) != 1 || !doc.Assets[0].Kept {
		t.Fatalf("over the limit: %+v, error %v, want one kept asset", doc.Assets, err)
	}
}

func TestWriteRefusesAnAssetThatReadWouldDrop(t *testing.T) {
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg"/>`)
	bomb := pngSized(20000, 20000)
	good := newAsset(t, pngBytes(5))
	cases := map[string]Asset{
		"svg":           {ID: AssetID(svg), Ext: "svg", Type: "image/svg+xml", Data: svg},
		"svg as png":    {ID: AssetID(svg), Ext: "png", Type: "image/png", Data: svg},
		"pixel bomb":    {ID: AssetID(bomb), Ext: "png", Type: "image/png", Data: bomb},
		"wrong ext":     {ID: good.ID, Ext: "gif", Type: "image/gif", Data: good.Data},
		"empty":         {ID: AssetID(nil), Ext: "png", Type: "image/png"},
		"not an image":  {ID: AssetID([]byte("x")), Ext: "png", Type: "image/png", Data: []byte("x")},
		"zero by zero":  {ID: AssetID(pngSized(0, 0)), Ext: "png", Type: "image/png", Data: pngSized(0, 0)},
		"png at 2^32-1": {ID: AssetID(pngSized(1<<32-1, 1)), Ext: "png", Type: "image/png", Data: pngSized(1<<32-1, 1)},
	}
	for name, a := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := Write([]byte(goodDoc), []Asset{good, a}, testLimits)
			wantCode(t, err, CodeInvalid)
		})
	}
	if _, err := Write([]byte(goodDoc), []Asset{good}, testLimits); err != nil {
		t.Fatalf("Write() of a good asset: %v", err)
	}
}

func TestCodecInspectImageUsesItsPixelLimit(t *testing.T) {
	c := NewCodec(1<<20, 1<<19, 1<<18, 100)
	if _, err := c.InspectImage(pngSized(10, 10)); err != nil {
		t.Errorf("at the limit: %v", err)
	}
	if _, err := c.InspectImage(pngSized(11, 10)); !errors.Is(err, ErrImageDimensions) {
		t.Errorf("over the limit: error = %v, want %v", err, ErrImageDimensions)
	}
	if _, err := NewCodec(1<<20, 1<<19, 1<<18, 0).InspectImage(pngSized(MaxImageSide, 3051)); err != nil {
		t.Errorf("default limit: %v", err)
	}
}

func FuzzInspect(f *testing.F) {
	for _, data := range encodedImages(f) {
		f.Add(data)
	}
	f.Add(pngSized(20000, 20000))
	f.Add(jpegWithFrame(10, 10, segment(0xE1, 300)))
	f.Add(gifWith(5, 5, [4]uint16{0, 0, 5, 5}))
	f.Add(riff(vp8Chunk(10, 10)))
	f.Add(riff(vp8lChunk(10, 10)))
	f.Add(riff(vp8xChunk(animatedFlag, 10, 10), anmfChunk(0, 0, 10, 10)))
	f.Fuzz(func(t *testing.T, data []byte) {
		typ, err := Inspect(data, 0)
		if err == nil {
			sniffed, ok := Sniff(data)
			if !ok || sniffed != typ {
				t.Fatalf("Inspect() type %v, Sniff() %v, %v", typ, sniffed, ok)
			}
			if typ == typeJPEG {
				if cfg, above := goDecoderSizeAbove(data); above {
					t.Fatalf("Inspect() size is below %dx%d of the Go decoder", cfg.Width, cfg.Height)
				}
			}
			if _, err := Inspect(data, 1); err == nil {
				if w, h := sizeOf(typ, data); w*h != 1 {
					t.Fatalf("limit 1 passed for an image of %d by %d", w, h)
				}
			}
		} else if !errors.Is(err, ErrImageType) && !errors.Is(err, ErrImageDimensions) {
			t.Fatalf("Inspect() error = %v", err)
		}
		if allocs := testing.AllocsPerRun(1, func() { _, _ = Inspect(data, 0) }); allocs != 0 {
			t.Fatalf("Inspect() made %v allocations", allocs)
		}
	})
}

func BenchmarkInspectHostile(b *testing.B) {
	for name, data := range hostileInputs() {
		b.Run(name, func(b *testing.B) {
			b.ReportAllocs()
			for range b.N {
				_, _ = Inspect(data, 0)
			}
		})
	}
}
