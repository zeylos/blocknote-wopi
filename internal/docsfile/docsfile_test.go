package docsfile

import (
	"archive/zip"
	"bytes"
	"compress/flate"
	"hash/crc32"
	"io"
	"io/fs"
	"strings"
	"testing"
)

var testLimits = Limits{MaxEntries: 100, MaxDocumentBytes: 1 << 20, MaxTotalBytes: 4 << 20}

// pngBytes is a valid PNG header with an IHDR chunk, padded with n bytes.
func pngBytes(n int) []byte {
	b := []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89")
	return append(b, bytes.Repeat([]byte{7}, n)...)
}

func newAsset(t *testing.T, data []byte) Asset {
	t.Helper()
	typ, ok := Sniff(data)
	if !ok {
		t.Fatal("test asset is not an image")
	}
	return Asset{ID: AssetID(data), Ext: typ.Ext, Type: typ.Type, Data: data}
}

type tentry struct {
	name   string
	data   []byte
	method uint16
	mode   fs.FileMode
}

func plain(name string, data []byte) tentry {
	return tentry{name: name, data: data, method: zip.Deflate}
}

func buildZip(t *testing.T, entries ...tentry) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range entries {
		hdr := &zip.FileHeader{Name: e.name, Method: e.method}
		if e.mode != 0 {
			hdr.SetMode(e.mode)
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(e.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

const (
	goodInfo = `{"format":1,"schema":3,"generator":"blocknote-wopi"}`
	goodDoc  = `{"format":1,"schema":3,"blocks":[]}`
)

func goodEntries(extra ...tentry) []tentry {
	return append([]tentry{plain(InfoName, []byte(goodInfo)), plain(DocumentName, []byte(goodDoc))}, extra...)
}

func wantCode(t *testing.T, err error, code string) {
	t.Helper()
	if got := CodeOf(err); got != code {
		t.Fatalf("error = %v (code %q), want code %q", err, got, code)
	}
}

func TestRoundTrip(t *testing.T) {
	a1, a2 := newAsset(t, pngBytes(10)), newAsset(t, pngBytes(500))
	doc := []byte(`{"format":1,"schema":3,"blocks":[{"url":"asset:` + a1.ID + `"}]}`)
	archive, err := Write(doc, []Asset{a2, a1}, UniformLimits(1<<20))
	if err != nil {
		t.Fatalf("Write() error = %v", err)
	}
	got, err := Read(archive, testLimits)
	if err != nil {
		t.Fatalf("Read() error = %v", err)
	}
	if got.Format != 1 || got.Schema != 3 {
		t.Errorf("format, schema = %d, %d, want 1, 3", got.Format, got.Schema)
	}
	if !bytes.Equal(got.JSON, doc) {
		t.Errorf("document.json = %q, want %q", got.JSON, doc)
	}
	if len(got.Assets) != 2 {
		t.Fatalf("got %d assets, want 2", len(got.Assets))
	}
	byID := map[string]Asset{}
	for _, a := range got.Assets {
		byID[a.ID] = a
	}
	for _, want := range []Asset{a1, a2} {
		a := byID[want.ID]
		if !bytes.Equal(a.Data, want.Data) || a.Ext != "png" || a.Type != "image/png" {
			t.Errorf("asset %s = %s %s, %d bytes, want png of %d bytes", want.ID, a.Ext, a.Type, len(a.Data), len(want.Data))
		}
	}
}

func TestWriteIsDeterministic(t *testing.T) {
	a1, a2 := newAsset(t, pngBytes(10)), newAsset(t, pngBytes(500))
	doc := []byte(goodDoc)
	first, err := Write(doc, []Asset{a1, a2}, UniformLimits(1<<20))
	if err != nil {
		t.Fatal(err)
	}
	second, err := Write(doc, []Asset{a2, a1}, UniformLimits(1<<20))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first, second) {
		t.Fatal("two packs of the same content gave different bytes")
	}
}

func TestWriteLayout(t *testing.T) {
	a := newAsset(t, pngBytes(10))
	archive, err := Write([]byte(goodDoc), []Asset{a}, UniformLimits(1<<20))
	if err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		t.Fatal(err)
	}
	want := []struct {
		name   string
		method uint16
	}{{"assets/" + a.ID + ".png", zip.Store}, {DocumentName, zip.Deflate}, {InfoName, zip.Deflate}}
	if len(zr.File) != len(want) {
		t.Fatalf("%d entries, want %d", len(zr.File), len(want))
	}
	for i, f := range zr.File {
		if f.Name != want[i].name || f.Method != want[i].method {
			t.Errorf("entry %d = %s method %d, want %s method %d", i, f.Name, f.Method, want[i].name, want[i].method)
		}
		if len(f.Extra) != 0 {
			t.Errorf("entry %s has %d bytes of extra fields", f.Name, len(f.Extra))
		}
		if !f.Modified.Equal(zr.File[0].Modified) {
			t.Errorf("entry %s has another modification time", f.Name)
		}
	}
	if got := zr.File[0].Modified.Year(); got != 1980 {
		t.Errorf("modification year = %d, want 1980", got)
	}
}

func TestWriteInfoFromEnvelope(t *testing.T) {
	cases := []struct {
		name, doc, want string
	}{
		{"envelope", `{"format":1,"schema":7,"blocks":[]}`, `{"format":1,"schema":7,"generator":"blocknote-wopi"}`},
		{"no schema", `{"format":1}`, `{"format":1,"generator":"blocknote-wopi"}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			archive, err := Write([]byte(tc.doc), nil, UniformLimits(1<<20))
			if err != nil {
				t.Fatal(err)
			}
			zr, _ := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
			for _, f := range zr.File {
				if f.Name != InfoName {
					continue
				}
				rc, _ := f.Open()
				got, _ := io.ReadAll(rc)
				_ = rc.Close()
				if string(got) != tc.want {
					t.Errorf("info.json = %s, want %s", got, tc.want)
				}
			}
		})
	}
}

func TestWriteTooLarge(t *testing.T) {
	a := newAsset(t, pngBytes(5000))
	_, err := Write([]byte(goodDoc), []Asset{a}, UniformLimits(1000))
	wantCode(t, err, CodeTooLarge)
}

func TestReferenced(t *testing.T) {
	id1, id2 := strings.Repeat("a", 32), strings.Repeat("0123456789abcdef", 2)
	doc := `{"x":"asset:` + id1 + `","y":"asset:` + id2 + `","z":"asset:` + id1 + `","w":"asset:` + strings.Repeat("a", 33) +
		`","v":"asset:short","u":"asset:` + strings.Repeat("A", 32) + `","t":"asset:` + strings.Repeat("b", 32)
	got := Referenced([]byte(doc))
	if len(got) != 3 {
		t.Fatalf("Referenced() = %v, want 3 identifiers", got)
	}
	for _, id := range []string{id1, id2, strings.Repeat("b", 32)} {
		if _, ok := got[id]; !ok {
			t.Errorf("Referenced() lacks %s", id)
		}
	}
}

func TestReadRules(t *testing.T) {
	good := newAsset(t, pngBytes(20))
	goodName := "assets/" + good.ID + ".png"
	zeros := strings.Repeat("0", 32)
	cases := []struct {
		name    string
		archive []byte
		code    string
		assets  int
	}{
		{"no archive", []byte("not a zip at all"), CodeInvalid, 0},
		{"empty bytes", nil, CodeInvalid, 0},
		{"empty archive", buildZip(t), CodeInvalid, 0},
		{"no document", buildZip(t, plain(InfoName, []byte(goodInfo))), CodeInvalid, 0},
		{"no info", buildZip(t, plain(DocumentName, []byte(goodDoc))), CodeInvalid, 0},
		{"format 2", buildZip(t, plain(InfoName, []byte(`{"format":2,"schema":1}`)), plain(DocumentName, []byte(goodDoc))), CodeNewer, 0},
		{"format 0", buildZip(t, plain(InfoName, []byte(`{"format":0}`)), plain(DocumentName, []byte(goodDoc))), CodeInvalid, 0},
		{"format text", buildZip(t, plain(InfoName, []byte(`{"format":"1"}`)), plain(DocumentName, []byte(goodDoc))), CodeInvalid, 0},
		{"info not json", buildZip(t, plain(InfoName, []byte(`nope`)), plain(DocumentName, []byte(goodDoc))), CodeInvalid, 0},
		{"document not json", buildZip(t, plain(InfoName, []byte(goodInfo)), plain(DocumentName, []byte(`{"a":`))), CodeInvalid, 0},
		{"svg asset", buildZip(t, goodEntries(tentry{name: "assets/" + AssetID([]byte("<svg/>")) + ".svg", data: []byte("<svg/>")})...), "", 1},
		{"minimal", buildZip(t, goodEntries()...), "", 0},
		{"good asset", buildZip(t, goodEntries(tentry{name: goodName, data: good.Data, method: zip.Store})...), "", 1},
		{"duplicate document", buildZip(t, goodEntries(plain(DocumentName, []byte(goodDoc)))...), CodeInvalid, 0},
		{"duplicate asset id", buildZip(t, goodEntries(
			tentry{name: goodName, data: good.Data},
			tentry{name: "assets/" + good.ID + ".jpg", data: good.Data})...), CodeInvalid, 0},
		{"path with dots", buildZip(t, goodEntries(plain("../document.json", []byte("evil")), plain("assets/../x.png", good.Data))...), "", 0},
		{"absolute path", buildZip(t, goodEntries(plain("/etc/passwd", []byte("x")), plain("/document.json", []byte("evil")))...), "", 0},
		{"nested document", buildZip(t, goodEntries(plain("sub/document.json", []byte("evil")))...), "", 0},
		{"unknown entry", buildZip(t, goodEntries(plain("thumbnail.png", good.Data), plain("assets/", nil))...), "", 0},
		{"symlink asset", buildZip(t, goodEntries(tentry{name: goodName, data: []byte("../../x"), mode: fs.ModeSymlink | 0o777})...), "", 0},
		{"symlink document", buildZip(t, plain(InfoName, []byte(goodInfo)), tentry{name: DocumentName, data: []byte("/etc/passwd"), mode: fs.ModeSymlink | 0o777}), CodeInvalid, 0},
		{"wrong hash", buildZip(t, goodEntries(tentry{name: "assets/" + zeros + ".png", data: good.Data})...), "", 0},
		{"wrong type", buildZip(t, goodEntries(tentry{name: "assets/" + AssetID([]byte("<html>")) + ".png", data: []byte("<html>")})...), "", 1},
		{"unknown extension", buildZip(t, goodEntries(tentry{name: "assets/" + good.ID + ".bmp", data: good.Data})...), "", 0},
		{"upper-case id", buildZip(t, goodEntries(tentry{name: "assets/" + strings.ToUpper(good.ID) + ".png", data: good.Data})...), "", 0},
		{"too many entries", func() []byte {
			var es []tentry
			for i := range 101 {
				es = append(es, plain("junk/"+strings.Repeat("a", i+1), nil))
			}
			return buildZip(t, append(goodEntries(), es...)...)
		}(), CodeTooLarge, 0},
		{"zip bomb", buildZip(t, goodEntries(plain("bomb.bin", make([]byte, 16<<20)))...), CodeTooLarge, 0},
		{"large document", buildZip(t, plain(InfoName, []byte(goodInfo)), plain(DocumentName, []byte(`{"a":"`+strings.Repeat("x", 2<<20)+`"}`))), CodeTooLarge, 0},
		{"large info", buildZip(t, plain(InfoName, []byte(`{"format":1,"pad":"`+strings.Repeat("x", 70<<10)+`"}`)), plain(DocumentName, []byte(goodDoc))), CodeTooLarge, 0},
		{"sum of assets", buildZip(t, goodEntries(
			tentry{name: "assets/" + AssetID(pngBytes(3<<20)) + ".png", data: pngBytes(3 << 20), method: zip.Store},
			tentry{name: "assets/" + AssetID(pngBytes(3<<20+1)) + ".png", data: pngBytes(3<<20 + 1), method: zip.Store})...), CodeTooLarge, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doc, err := Read(tc.archive, testLimits)
			wantCode(t, err, tc.code)
			if tc.code == "" && len(doc.Assets) != tc.assets {
				t.Errorf("got %d assets, want %d", len(doc.Assets), tc.assets)
			}
		})
	}
}

// rawEntry writes an entry with a header that declares size, around the bytes that the caller deflated.
func rawZip(t *testing.T, name string, declared uint64, actual []byte) []byte {
	t.Helper()
	var packed bytes.Buffer
	fw, _ := flate.NewWriter(&packed, flate.DefaultCompression)
	_, _ = fw.Write(actual)
	_ = fw.Close()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.CreateRaw(&zip.FileHeader{
		Name: name, Method: zip.Deflate, CRC32: crc32.ChecksumIEEE(actual),
		CompressedSize64: uint64(packed.Len()), UncompressedSize64: declared,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write(packed.Bytes())
	for _, e := range goodEntries()[:1] {
		w2, _ := zw.Create(e.name)
		_, _ = w2.Write(e.data)
	}
	_ = zw.Close()
	return buf.Bytes()
}

func TestReadDeclaredSizeLies(t *testing.T) {
	actual := []byte(goodDoc)
	t.Run("declared smaller than actual", func(t *testing.T) {
		_, err := Read(rawZip(t, DocumentName, 5, actual), testLimits)
		wantCode(t, err, CodeInvalid)
	})
	t.Run("declared larger than actual", func(t *testing.T) {
		_, err := Read(rawZip(t, DocumentName, uint64(len(actual))+50, actual), testLimits)
		wantCode(t, err, CodeInvalid)
	})
	t.Run("declared above the limit, actual small", func(t *testing.T) {
		_, err := Read(rawZip(t, DocumentName, 1<<40, actual), testLimits)
		wantCode(t, err, CodeTooLarge)
	})
	t.Run("declared exact", func(t *testing.T) {
		if _, err := Read(rawZip(t, DocumentName, uint64(len(actual)), actual), testLimits); err != nil {
			t.Fatalf("Read() error = %v", err)
		}
	})
	t.Run("high ratio inflates less than the limit", func(t *testing.T) {
		big := bytes.Repeat([]byte(" "), 900<<10)
		doc := append(append([]byte(`{"a":1`), big...), '}')
		got, err := Read(rawZip(t, DocumentName, uint64(len(doc)), doc), testLimits)
		if err != nil || len(got.JSON) != len(doc) {
			t.Fatalf("Read() = %d bytes, error %v, want %d bytes", len(got.JSON), err, len(doc))
		}
	})
}

func TestReadLargeAssetIsKept(t *testing.T) {
	big := newAsset(t, pngBytes(3<<20))
	doc, err := Read(buildZip(t, goodEntries(tentry{name: "assets/" + big.ID + ".png", data: big.Data, method: zip.Store})...), testLimits)
	if err != nil || len(doc.Assets) != 1 {
		t.Fatalf("Read() = %d assets, error %v, want 1 asset", len(doc.Assets), err)
	}
}

func TestReadStoresSniffedType(t *testing.T) {
	png := pngBytes(30)
	doc, err := Read(buildZip(t, goodEntries(tentry{name: "assets/" + AssetID(png) + ".jpg", data: png})...), testLimits)
	if err != nil || len(doc.Assets) != 1 || doc.Assets[0].Ext != "png" || doc.Assets[0].Type != "image/png" {
		t.Fatalf("Read() = %+v, error %v, want one png asset", doc.Assets, err)
	}
}

func TestSniff(t *testing.T) {
	jpeg := append([]byte{0xFF, 0xD8, 0xFF, 0xE0}, make([]byte, 20)...)
	webp := append([]byte("RIFF\x24\x00\x00\x00WEBPVP8 "), make([]byte, 20)...)
	cases := []struct {
		name string
		data []byte
		want string
	}{
		{"png", pngBytes(5), "png"},
		{"png cut", pngBytes(0)[:20], ""},
		{"png signature only", []byte("\x89PNG\r\n\x1a\n"), ""},
		{"png without IHDR", append([]byte("\x89PNG\r\n\x1a\n\x00\x00\x00\x0dJUNK"), make([]byte, 30)...), ""},
		{"jpeg", jpeg, "jpg"},
		{"jpeg cut", []byte{0xFF, 0xD8}, ""},
		{"gif87", []byte("GIF87a\x01\x00"), "gif"},
		{"gif89", []byte("GIF89a\x01\x00"), "gif"},
		{"gif cut", []byte("GIF8"), ""},
		{"webp", webp, "webp"},
		{"riff not webp", []byte("RIFF\x24\x00\x00\x00WAVEfmt "), ""},
		{"svg plain", []byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`), ""},
		{"svg bom", append([]byte{0xEF, 0xBB, 0xBF}, `<svg/>`...), ""},
		{"svg space first", []byte("  \r\n\t<svg width='1'/>"), ""},
		{"svg xml declaration", []byte(`<?xml version="1.0" encoding="UTF-8"?><svg/>`), ""},
		{"svg comment", []byte(`<!-- a <b> --><svg/>`), ""},
		{"svg doctype", []byte(`<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg/>`), ""},
		{"svg doctype subset", []byte(`<!DOCTYPE svg [ <!ENTITY a "x>y"> ]><svg/>`), ""},
		{"svg all prolog", []byte("\xEF\xBB\xBF<?xml version='1.0'?>\n<!-- c -->\n<!DOCTYPE svg>\n<svg/>"), ""},
		{"html with svg later", []byte(`<html><body><svg/></body></html>`), ""},
		{"html comment then html", []byte(`<!-- <svg> --><html><svg/></html>`), ""},
		{"svg name prefix", []byte(`<svgx/>`), ""},
		{"svg with a namespace prefix", []byte(`<svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>`), ""},
		{"svg with a long prefix", []byte("<" + strings.Repeat("a", 40) + ":svg/>"), ""},
		{"other element with a prefix", []byte(`<x:html/>`), ""},
		{"svg cut", []byte(`<sv`), ""},
		{"svg in text", []byte(`hello <svg/>`), ""},
		{"nul byte", []byte("<svg\x00/>"), ""},
		{"unterminated comment", []byte(`<!-- <svg/>`), ""},
		{"unterminated doctype", []byte(`<!DOCTYPE svg <svg/>`), ""},
		{"empty", nil, ""},
		{"text", []byte("hello"), ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			typ, ok := Sniff(tc.data)
			if tc.want == "" {
				if ok {
					t.Fatalf("Sniff() = %v, want no type", typ)
				}
				return
			}
			if !ok || typ.Ext != tc.want {
				t.Fatalf("Sniff() = %v, %v, want %s", typ, ok, tc.want)
			}
		})
	}
}

func TestValidID(t *testing.T) {
	for id, want := range map[string]bool{
		strings.Repeat("a", 32): true, strings.Repeat("0", 32): true, strings.Repeat("a", 31): false,
		strings.Repeat("a", 33): false, strings.Repeat("A", 32): false, strings.Repeat("g", 32): false, "": false,
	} {
		if got := ValidID(id); got != want {
			t.Errorf("ValidID(%q) = %v, want %v", id, got, want)
		}
	}
}

func TestStore(t *testing.T) {
	s := NewStore()
	a, b := newAsset(t, pngBytes(10)), newAsset(t, pngBytes(20))
	if existed, err := s.Add(a, 100); existed || err != nil {
		t.Fatalf("Add() = %v, %v, want new", existed, err)
	}
	if existed, err := s.Add(a, 100); !existed || err != nil {
		t.Fatalf("second Add() = %v, %v, want existed", existed, err)
	}
	if _, err := s.Add(b, 40); err != ErrStoreFull {
		t.Fatalf("Add() over the budget error = %v, want ErrStoreFull", err)
	}
	checkStoreAfterAdd(t, s, a, b)
	checkStoreSelectAndReset(t, s, a, b)
}

func checkStoreAfterAdd(t *testing.T, s *Store, a, b Asset) {
	t.Helper()
	if _, ok := s.Get(b.ID); ok {
		t.Fatal("a refused asset is in the store")
	}
	if s.Bytes() != int64(len(a.Data)) {
		t.Fatalf("Bytes() = %d, want %d", s.Bytes(), len(a.Data))
	}
}

func checkStoreSelectAndReset(t *testing.T, s *Store, a, b Asset) {
	t.Helper()
	if _, _, ok := s.Select(nil); ok {
		t.Fatal("Select() of a store that is not loaded gave ok")
	}
	s.Merge(nil)
	got, missing, ok := s.Select(map[string]struct{}{a.ID: {}, b.ID: {}})
	if !ok || len(got) != 1 || got[0].ID != a.ID || len(missing) != 1 || missing[0] != b.ID {
		t.Fatalf("Select() = %v, %v, %v, want the first asset and the second identifier as missing", got, missing, ok)
	}
	s.Reset()
	if s.Bytes() != 0 || s.Loaded() {
		t.Fatal("Reset() left bytes or the loaded mark")
	}
}

func TestStoreEnsureLoaded(t *testing.T) {
	s := NewStore()
	a := newAsset(t, pngBytes(10))
	calls := 0
	load := func() ([]Asset, error) { calls++; return []Asset{a}, nil }
	for range 3 {
		if err := s.EnsureLoaded(load); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 1 || !s.Loaded() {
		t.Fatalf("load ran %d times, loaded = %v, want 1 and true", calls, s.Loaded())
	}
	s.Reset()
	if err := s.EnsureLoaded(load); err != nil || calls != 2 {
		t.Fatalf("after Reset: load ran %d times, error %v, want 2", calls, err)
	}
}

func TestCodec(t *testing.T) {
	c := NewCodec(1<<20, 1<<19, 1<<18, 0)
	doc, assets, err := c.Unpack(nil)
	if err != nil || doc == nil || len(doc) != 0 || assets != nil {
		t.Fatalf("Unpack(zero bytes) = %v, %v, %v, want an empty document", doc, assets, err)
	}
	_, _, err = c.Unpack([]byte("junk"))
	wantCode(t, err, CodeInvalid)

	used, unused := newAsset(t, pngBytes(10)), newAsset(t, pngBytes(11))
	store := NewStore()
	store.Merge([]Asset{used, unused})
	body := []byte(`{"format":1,"schema":2,"blocks":[{"url":"asset:` + used.ID + `"}]}`)
	packed, missing, err := c.Pack(body, store)
	if err != nil || len(missing) != 0 {
		t.Fatal(err)
	}
	got, err := Read(packed, Limits{MaxEntries: 10, MaxDocumentBytes: 1 << 19, MaxTotalBytes: 1 << 20})
	if err != nil || len(got.Assets) != 1 || got.Assets[0].ID != used.ID {
		t.Fatalf("Read(Pack()) = %d assets, error %v, want only the used asset", len(got.Assets), err)
	}
	if c.AssetBudget() >= c.HostLimit() || c.AssetBudget() <= 0 {
		t.Fatalf("AssetBudget() = %d, want a value below %d", c.AssetBudget(), c.HostLimit())
	}
}

func FuzzRead(f *testing.F) {
	good := newAssetForFuzz()
	archive, _ := Write([]byte(goodDoc), []Asset{good}, UniformLimits(1<<20))
	f.Add(archive)
	mixed, _ := Write([]byte(goodDoc), mediaAssets(&testing.T{}), UniformLimits(1<<20))
	f.Add(mixed)
	f.Add(mixed[:len(mixed)/2])
	f.Add([]byte("PK\x03\x04"))
	f.Add([]byte{})
	f.Add(archive[:len(archive)/2])
	lim := Limits{MaxEntries: 50, MaxDocumentBytes: 1 << 16, MaxTotalBytes: 1 << 20}
	f.Fuzz(func(t *testing.T, data []byte) {
		doc, err := Read(data, lim)
		if err != nil {
			if CodeOf(err) == "" {
				t.Fatalf("Read() returned an error that is no *Error: %v", err)
			}
			return
		}
		var total int
		total += len(doc.JSON)
		for _, a := range doc.Assets {
			if AssetID(a.Data) != a.ID {
				t.Fatalf("asset %s has bytes with another identifier", a.ID)
			}
			total += len(a.Data)
		}
		if int64(total) > lim.MaxTotalBytes {
			t.Fatalf("Read() returned %d bytes, above the limit", total)
		}
	})
}

func newAssetForFuzz() Asset {
	data := pngBytes(30)
	return Asset{ID: AssetID(data), Ext: "png", Type: "image/png", Data: data}
}
