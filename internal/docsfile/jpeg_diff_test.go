package docsfile

import (
	"bytes"
	"image"
	"math/rand"
	"testing"
)

// goDecoderSizeAbove tells if the Go decoder reads a JPEG size that is larger than the size of Inspect.
func goDecoderSizeAbove(data []byte) (cfg image.Config, above bool) {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || format != "jpeg" {
		return cfg, false
	}
	w, h := jpegSize(data)
	return cfg, int64(cfg.Width) > w || int64(cfg.Height) > h
}

// A size below the one of the Go decoder is a failure: a browser would draw a larger bitmap than the check allowed.
func TestInspectJPEGNeverBelowGoDecoder(t *testing.T) {
	seeds := [][]byte{
		encodedImages(t)["jpg"],
		jpegWithFrame(33, 17, []byte{1, 2, 0xFF, 0xFF}, segment(0xE1, 40), []byte{0, 0, 0xFF, 0}),
	}
	r := rand.New(rand.NewSource(7))
	checked := 0
	for range 100000 {
		data := bytes.Clone(seeds[r.Intn(len(seeds))])
		for range 1 + r.Intn(4) {
			data[r.Intn(len(data))] = byte(r.Intn(256))
		}
		if typ, err := Inspect(data, 1<<62); err != nil || typ != typeJPEG {
			continue
		}
		cfg, above := goDecoderSizeAbove(data)
		if above {
			w, h := jpegSize(data)
			t.Fatalf("Inspect() size %dx%d is below %dx%d of the Go decoder", w, h, cfg.Width, cfg.Height)
		}
		if cfg.Width > 0 {
			checked++
		}
	}
	if checked < 1000 {
		t.Fatalf("only %d inputs were compared", checked)
	}
}
