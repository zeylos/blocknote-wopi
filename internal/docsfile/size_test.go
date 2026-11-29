package docsfile

import (
	"archive/zip"
	"bytes"
	"math/rand/v2"
	"strconv"
	"strings"
	"testing"
	"time"
)

// distinctPNG returns a valid PNG-like asset whose bytes depend on n and size.
func distinctPNG(n, size int) Asset {
	data := pngBytes(max(size-33, 4))
	data[len(data)-1] = byte(n)
	data[len(data)-2] = byte(n >> 8)
	return Asset{ID: AssetID(data), Ext: "png", Type: "image/png", Data: data}
}

// N1: a file that Write makes is always a file that Read accepts, also when a document that
// compresses well makes the archive small and the unpacked sum large.
func TestWriteAndReadAgreeOnSizes(t *testing.T) {
	lim := Limits{MaxEntries: 20, MaxDocumentBytes: 40 << 10, MaxTotalBytes: 100 << 10}
	rng := rand.New(rand.NewPCG(1, 2))
	var accepted, refused int
	for i := range 400 {
		docSize := rng.IntN(lim.MaxDocumentBytes32() + 8<<10)
		doc := []byte(`{"format":1,"pad":"` + strings.Repeat("a", max(docSize-30, 0)) + `"}`)
		var assets []Asset
		seen := map[string]bool{}
		for range rng.IntN(5) {
			a := distinctPNG(i*10+len(assets), 20<<10+rng.IntN(30<<10))
			if !seen[a.ID] {
				seen[a.ID] = true
				assets = append(assets, a)
			}
		}
		archive, err := Write(doc, assets, lim)
		if err != nil {
			refused++
			if CodeOf(err) != CodeTooLarge {
				t.Fatalf("case %d: Write() error = %v, want docs-too-large", i, err)
			}
			continue
		}
		accepted++
		if _, err := Read(archive, lim); err != nil {
			t.Fatalf("case %d: document %d bytes, %d assets: Write made a file that Read refuses: %v", i, len(doc), len(assets), err)
		}
	}
	if accepted < 40 || refused < 40 {
		t.Fatalf("the cases are not spread: %d accepted, %d refused", accepted, refused)
	}
}

func (l Limits) MaxDocumentBytes32() int { return int(l.MaxDocumentBytes) }

// A case with scaled limits: the archive is small, the unpacked sum is above the limit.
func TestWriteRefusesAUnpackedSumAboveTheLimit(t *testing.T) {
	lim := Limits{MaxEntries: MaxEntries, MaxDocumentBytes: 500 << 10, MaxTotalBytes: 1 << 20}
	doc := []byte(`{"format":1,"pad":"` + strings.Repeat("a", 190<<10) + `"}`)
	assets := []Asset{distinctPNG(1, 450<<10), distinctPNG(2, 450<<10)}
	_, err := Write(doc, assets, lim)
	if CodeOf(err) != CodeTooLarge {
		t.Fatalf("Write() error = %v, want docs-too-large (the archive is %d bytes less than the limit)", err, lim.MaxTotalBytes)
	}
	if _, err := Write(doc, assets[:1], lim); err != nil {
		t.Fatalf("Write() with one asset error = %v", err)
	}
}

func TestWriteAndReadAgreeOnTheCountOfEntries(t *testing.T) {
	lim := UniformLimits(64 << 20)
	var assets []Asset
	for i := range MaxEntries - 2 {
		assets = append(assets, distinctPNG(i, 40))
	}
	archive, err := Write([]byte(goodDoc), assets, lim)
	if err != nil {
		t.Fatalf("Write() of %d entries error = %v", MaxEntries, err)
	}
	doc, err := Read(archive, lim)
	if err != nil || len(doc.Assets) != len(assets) {
		t.Fatalf("Read() = %d assets, error %v, want %d assets", len(doc.Assets), err, len(assets))
	}
	_, err = Write([]byte(goodDoc), append(assets, distinctPNG(MaxEntries, 40)), lim)
	if CodeOf(err) != CodeTooLarge {
		t.Fatalf("Write() of %d entries error = %v, want docs-too-large", MaxEntries+1, err)
	}
}

// N3: the keys are read with exact case, and a repeated key is refused.
func TestCheckDocumentKeys(t *testing.T) {
	for doc, want := range map[string]string{
		`{"format":1}`:                             "",
		`{"format":1,"schema":2,"blocks":[]}`:      "",
		`{"format":7,"FORMAT":1}`:                  CodeNewer,
		`{"FORMAT":1,"format":7}`:                  CodeNewer,
		`{"Format":1}`:                             CodeInvalid,
		`{"format":1,"format":7}`:                  CodeInvalid,
		`{"format":1,"schema":1,"schema":2}`:       CodeInvalid,
		`{"format":1,"blocks":[],"blocks":[]}`:     CodeInvalid,
		"{\"fo\\u0072mat\":1}":                     "",
		"{\"fo\\u0072mat\":1,\"format\":1}":        CodeInvalid,
		`{"format":1,"x":{"format":9}}`:            "",
		`{"x":{"format":1,"format":2},"format":1}`: "",
		`{"x":"a\"b","format":1}`:                  "",
		`{"format":1.0}`:                           CodeInvalid,
		`{ "format" : 1 , "schema" : 3 }`:          "",
		`{"format":1,"schema":null}`:               CodeInvalid,
		`[{"format":1}]`:                           CodeInvalid,
		`{}`:                                       CodeInvalid,
	} {
		if got := CodeOf(CheckDocument([]byte(doc))); got != want {
			t.Errorf("CheckDocument(%s) code = %q, want %q", doc, got, want)
		}
	}
	var many strings.Builder
	many.WriteString(`{"format":1`)
	for i := range 70 {
		many.WriteString(`,"k` + strconv.Itoa(i) + `":0`)
	}
	many.WriteString(`}`)
	if CodeOf(CheckDocument([]byte(many.String()))) != CodeInvalid {
		t.Error("a top level with 71 keys was accepted")
	}
}

func TestCheckDocumentCostForALargeDocument(t *testing.T) {
	var b bytes.Buffer
	b.WriteString(`{"format":1,"schema":1,"blocks":[`)
	for b.Len() < 49<<20 {
		b.WriteString(`{"type":"paragraph","props":{"textColor":"default"},"content":[{"type":"text","text":"hello world","styles":{}}],"children":[]},`)
	}
	b.WriteString(`{}]}`)
	start := time.Now()
	if err := CheckDocument(b.Bytes()); err != nil {
		t.Fatal(err)
	}
	t.Logf("CheckDocument of %d MiB: %v", b.Len()>>20, time.Since(start))
}

func FuzzPackRead(f *testing.F) {
	f.Add([]byte(goodDoc), 0, 0)
	f.Add([]byte(`{"format":1,"a":"`+strings.Repeat("x", 5000)+`"}`), 3, 9000)
	f.Add([]byte(`{"format":2}`), 1, 1)
	lim := Limits{MaxEntries: 8, MaxDocumentBytes: 8 << 10, MaxTotalBytes: 20 << 10}
	f.Fuzz(func(t *testing.T, doc []byte, nAssets, size int) {
		var assets []Asset
		for i := range min(max(nAssets, 0), 6) {
			assets = append(assets, distinctPNG(i, 40+min(max(size, 0), 12<<10)))
		}
		archive, err := Write(doc, assets, lim)
		if err != nil {
			if CodeOf(err) == "" {
				t.Fatalf("Write() error %v is no *Error", err)
			}
			return
		}
		if _, err := Read(archive, lim); err != nil {
			t.Fatalf("Write made a file that Read refuses: %v", err)
		}
	})
}

func TestSizeLimitsAreInclusive(t *testing.T) {
	big := Limits{MaxEntries: MaxEntries, MaxDocumentBytes: 1 << 20, MaxTotalBytes: 1 << 20}
	rng := rand.New(rand.NewPCG(3, 4))
	var pad strings.Builder
	for pad.Len() < 1000 {
		pad.WriteString(strconv.FormatUint(rng.Uint64(), 36))
	}
	doc := []byte(`{"format":1,"pad":"` + pad.String() + `"}`)
	asset := distinctPNG(1, 300)
	archive, err := Write(doc, []Asset{asset}, big)
	if err != nil {
		t.Fatalf("Write() error = %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		t.Fatal(err)
	}
	var unpacked int64
	for _, f := range zr.File {
		unpacked += int64(f.UncompressedSize64)
	}
	with := func(document, total int64) Limits {
		return Limits{MaxEntries: MaxEntries, MaxDocumentBytes: document, MaxTotalBytes: total}
	}
	cases := []struct {
		name  string
		lim   Limits
		large bool
	}{
		{"document at the limit", with(int64(len(doc)), 1<<20), false},
		{"document above the limit", with(int64(len(doc))-1, 1<<20), true},
		{"archive at the limit", with(1<<20, int64(len(archive))), false},
		{"archive above the limit", with(1<<20, int64(len(archive))-1), true},
	}
	for _, c := range cases {
		_, err := Write(doc, []Asset{asset}, c.lim)
		if got := CodeOf(err) == CodeTooLarge; got != c.large || (err != nil) != c.large {
			t.Errorf("Write() %s: error = %v, want too large = %v", c.name, err, c.large)
		}
	}
	readCases := []struct {
		name  string
		lim   Limits
		large bool
	}{
		{"document at the limit", with(int64(len(doc)), 1<<20), false},
		{"document above the limit", with(int64(len(doc))-1, 1<<20), true},
		{"unpacked sum at the limit", with(1<<20, unpacked), false},
		{"unpacked sum above the limit", with(1<<20, unpacked-1), true},
	}
	for _, c := range readCases {
		_, err := Read(archive, c.lim)
		if got := CodeOf(err) == CodeTooLarge; got != c.large || (err != nil) != c.large {
			t.Errorf("Read() %s: error = %v, want too large = %v", c.name, err, c.large)
		}
	}
}
