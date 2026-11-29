package docsfile

import (
	"archive/zip"
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

func ftyp(brand string, n int) []byte {
	return append(append([]byte("\x00\x00\x00\x18ftyp"), brand...), bytes.Repeat([]byte{1}, 12+n)...)
}

func webm(n int) []byte {
	return append([]byte("\x1a\x45\xdf\xa3\x93\x42\x82\x84webm"), bytes.Repeat([]byte{2}, n)...)
}

func wav(n int) []byte {
	return append([]byte("RIFF\x24\x00\x00\x00WAVEfmt "), bytes.Repeat([]byte{3}, n)...)
}

func TestSniffMedia(t *testing.T) {
	cases := []struct {
		name string
		data []byte
		want string
	}{
		{"mp4 isom", ftyp("isom", 4), "mp4"},
		{"mp4 mp42", ftyp("mp42", 4), "mp4"},
		{"mp4 avc1", ftyp("avc1", 4), "mp4"},
		{"mp4 M4V", ftyp("M4V ", 4), "mp4"},
		{"m4a", ftyp("M4A ", 4), "m4a"},
		{"m4b", ftyp("M4B ", 4), "m4a"},
		{"quicktime", ftyp("qt  ", 4), ""},
		{"heic", ftyp("heic", 4), ""},
		{"heif", ftyp("mif1", 4), ""},
		{"avif", ftyp("avif", 4), ""},
		{"3gp", ftyp("3gp4", 4), ""},
		{"short ftyp", []byte("\x00\x00\x00\x18ftypis"), ""},
		{"webm", webm(8), "webm"},
		{"matroska", []byte("\x1a\x45\xdf\xa3\x93\x42\x82\x88matroska"), ""},
		{"ogg", []byte("OggS\x00\x02"), "ogg"},
		{"id3", []byte("ID3\x04\x00"), "mp3"},
		{"mpeg frame", []byte{0xFF, 0xFB, 0x90, 0x00}, "mp3"},
		{"mpeg layer II", []byte{0xFF, 0xFD, 0x90, 0x00}, ""},
		{"mpeg bitrate 15", []byte{0xFF, 0xFB, 0xF0, 0x00}, ""},
		{"mpeg bitrate 0", []byte{0xFF, 0xFB, 0x00, 0x00}, ""},
		{"mpeg rate 3", []byte{0xFF, 0xFB, 0x9C, 0x00}, ""},
		{"mpeg version 1", []byte{0xFF, 0xEB, 0x90, 0x00}, ""},
		{"adts", []byte{0xFF, 0xF1, 0x50, 0x80}, ""},
		{"wav", wav(4), "wav"},
		{"avi", []byte("RIFF\x24\x00\x00\x00AVI LIST"), ""},
		{"flac", []byte("fLaC\x00"), "flac"},
		{"png", pngBytes(4), ""},
		{"empty", nil, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			typ, ok := SniffMedia(tc.data)
			if tc.want == "" {
				if ok {
					t.Fatalf("SniffMedia() = %v, want no type", typ)
				}
				return
			}
			if !ok || typ.Ext != tc.want {
				t.Fatalf("SniffMedia() = %v, %v, want %s", typ, ok, tc.want)
			}
		})
	}
}

func TestSniffMediaTable(t *testing.T) {
	raw, err := os.ReadFile("testdata/sniff-table.json")
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Cases []struct {
			Name string  `json:"name"`
			Hex  string  `json:"hex"`
			Type *string `json:"type"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Cases) < 40 {
		t.Fatalf("the table has %d cases, want at least 40", len(table.Cases))
	}
	for _, tc := range table.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			data, err := hex.DecodeString(tc.Hex)
			if err != nil {
				t.Fatal(err)
			}
			typ, ok := SniffMedia(data)
			switch {
			case tc.Type == nil && ok:
				t.Fatalf("SniffMedia() = %v, want no type", typ)
			case tc.Type != nil && (!ok || typ.Type != *tc.Type):
				t.Fatalf("SniffMedia() = %v, %v, want %s", typ, ok, *tc.Type)
			}
		})
	}
}

func TestClassifyUpload(t *testing.T) {
	c := NewCodec(1<<20, 1<<19, 1<<10, 0).WithMediaLimit(1 << 19)
	cases := []struct {
		name string
		data []byte
		kind Kind
		want string
		err  error
	}{
		{"image", pngBytes(4), KindImage, "png", nil},
		{"image kind, video", ftyp("isom", 4), KindImage, "", ErrImageType},
		{"image kind, text", []byte("hello"), KindImage, "", ErrImageType},
		{"media", ftyp("isom", 4), KindMedia, "mp4", nil},
		{"media kind, image", pngBytes(4), KindMedia, "", ErrMediaType},
		{"media kind, text", []byte("hello"), KindMedia, "", ErrMediaType},
		{"file, image", pngBytes(4), KindFile, "png", nil},
		{"file, large image is a file", pngBytes(2 << 10), KindFile, "bin", nil},
		{"file, media", webm(4), KindFile, "webm", nil},
		{"file, heic", ftyp("heic", 4), KindFile, "bin", nil},
		{"file, text", []byte("hello"), KindFile, "bin", nil},
		{"file, empty", nil, KindFile, "bin", nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			typ, err := c.ClassifyUpload(tc.data, tc.kind)
			if !errors.Is(err, tc.err) {
				t.Fatalf("error = %v, want %v", err, tc.err)
			}
			if typ.Ext != tc.want {
				t.Fatalf("ext = %q, want %q", typ.Ext, tc.want)
			}
		})
	}
	if typ, _ := c.ClassifyUpload([]byte("x"), KindFile); typ.Type != "application/octet-stream" {
		t.Fatalf("type of a file = %q", typ.Type)
	}
}

func TestClassifyUploadFileWithTooManyPixelsIsAFile(t *testing.T) {
	c := NewCodec(1<<20, 1<<19, 1<<10, 100)
	data := pngBytes(4)
	data[19], data[23] = 200, 200
	if _, err := c.ClassifyUpload(data, KindImage); !errors.Is(err, ErrImageDimensions) {
		t.Fatalf("image kind error = %v, want ErrImageDimensions", err)
	}
	if typ, err := c.ClassifyUpload(data, KindFile); err != nil || typ.Ext != "bin" {
		t.Fatalf("file kind = %v, %v, want bin", typ, err)
	}
}

func TestParseKind(t *testing.T) {
	for in, want := range map[string]Kind{"": KindImage, "image": KindImage, "media": KindMedia, "file": KindFile} {
		if got, ok := ParseKind(in); !ok || got != want {
			t.Errorf("ParseKind(%q) = %q, %v", in, got, ok)
		}
	}
	if _, ok := ParseKind("Image"); ok {
		t.Error("ParseKind accepts a kind with another case")
	}
}

func TestMediaLimit(t *testing.T) {
	if got := NewCodec(1<<20, 1<<19, 1<<10, 0).MediaLimit(); got != 1<<10 {
		t.Errorf("default MediaLimit() = %d, want the image limit", got)
	}
	if got := NewCodec(1<<20, 1<<19, 1<<10, 0).WithMediaLimit(5 << 10).MediaLimit(); got != 5<<10 {
		t.Errorf("MediaLimit() = %d", got)
	}
}

func mediaAssets(t *testing.T) []Asset {
	t.Helper()
	mk := func(data []byte, typ ImageType) Asset {
		return Asset{ID: AssetID(data), Ext: typ.Ext, Type: typ.Type, Data: data}
	}
	return []Asset{
		newAsset(t, pngBytes(10)),
		mk(ftyp("isom", 30), typeMP4),
		mk(ftyp("M4A ", 30), typeM4A),
		mk(webm(30), typeWebM),
		mk([]byte("OggS\x00\x02rest"), typeOgg),
		mk([]byte("ID3\x04\x00rest"), typeMP3),
		mk(wav(30), typeWAV),
		mk([]byte("fLaC rest"), typeFLAC),
		mk([]byte("<html><script>alert(1)</script>"), TypeFile),
		mk(pngBytes(77), TypeFile),
		mk(nil, TypeFile),
	}
}

func infoText(t *testing.T, archive []byte) string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range zr.File {
		if f.Name == InfoName {
			rc, err := f.Open()
			if err != nil {
				t.Fatal(err)
			}
			defer rc.Close()
			var b bytes.Buffer
			if _, err := b.ReadFrom(rc); err != nil {
				t.Fatal(err)
			}
			return b.String()
		}
	}
	t.Fatal("no info.json")
	return ""
}

func TestWriteReadKeepsTheClassOfEachAsset(t *testing.T) {
	assets := mediaAssets(t)
	archive, err := Write([]byte(goodDoc), assets, testLimits)
	if err != nil {
		t.Fatal(err)
	}
	if got := infoText(t, archive); !strings.Contains(got, `"format":1`) {
		t.Fatalf("info.json = %s, want format 1", got)
	}
	doc, err := Read(archive, testLimits)
	if err != nil {
		t.Fatal(err)
	}
	if doc.Format != 1 || len(doc.Assets) != len(assets) {
		t.Fatalf("format %d, %d assets, want 1 and %d", doc.Format, len(doc.Assets), len(assets))
	}
	byID := map[string]Asset{}
	for _, a := range doc.Assets {
		byID[a.ID] = a
	}
	for _, want := range assets {
		got, ok := byID[want.ID]
		if !ok || got.Kept || got.Ext != want.Ext || got.Type != want.Type || !bytes.Equal(got.Data, want.Data) {
			t.Errorf("asset %s: got ext %q type %q kept %v, want ext %q type %q", want.ID, got.Ext, got.Type, got.Kept, want.Ext, want.Type)
		}
	}
	again, err := Write([]byte(goodDoc), doc.Assets, testLimits)
	if err != nil || !bytes.Equal(again, archive) {
		t.Fatalf("a second Write differs (err %v)", err)
	}
}

func TestFormatIsTheSameForEveryEntry(t *testing.T) {
	archive, err := Write([]byte(goodDoc), []Asset{newAsset(t, pngBytes(10))}, testLimits)
	if err != nil {
		t.Fatal(err)
	}
	if got := infoText(t, archive); !strings.Contains(got, `"format":1`) {
		t.Fatalf("info.json = %s, want format 1", got)
	}
	data := []byte("not a video")
	kept := Asset{ID: AssetID(data), Ext: "mp4", Data: data, Kept: true}
	archive, err = Write([]byte(goodDoc), []Asset{kept}, testLimits)
	if err != nil {
		t.Fatal(err)
	}
	if got := infoText(t, archive); !strings.Contains(got, `"format":1`) {
		t.Fatalf("info.json = %s, want format 1 for a kept media entry", got)
	}
	doc, err := Read(archive, testLimits)
	if err != nil || len(doc.Assets) != 1 || !doc.Assets[0].Kept || doc.Assets[0].Ext != "mp4" {
		t.Fatalf("Read() = %+v, %v, want one kept mp4 asset", doc.Assets, err)
	}
}

func TestMediaEntryWithOtherBytesIsKept(t *testing.T) {
	data := ftyp("M4A ", 8)
	archive := buildZip(t,
		plain(InfoName, []byte(`{"format":1,"schema":3}`)), plain(DocumentName, []byte(goodDoc)),
		tentry{name: "assets/" + AssetID(data) + ".mp4", data: data, method: zip.Store})
	doc, err := Read(archive, testLimits)
	if err != nil || len(doc.Assets) != 1 || !doc.Assets[0].Kept || doc.Assets[0].Type != "" {
		t.Fatalf("Read() = %+v, %v, want one kept asset", doc.Assets, err)
	}
	mismatch := Asset{ID: AssetID(data), Ext: "mp4", Type: "video/mp4", Data: data}
	if _, err := Write([]byte(goodDoc), []Asset{mismatch}, testLimits); CodeOf(err) != CodeInvalid {
		t.Fatalf("Write() of a mismatch = %v, want invalid", err)
	}
}

func TestFileEntryTakesAnyBytes(t *testing.T) {
	data := pngBytes(5)
	archive := buildZip(t,
		plain(InfoName, []byte(`{"format":1}`)), plain(DocumentName, []byte(goodDoc)),
		tentry{name: "assets/" + AssetID(data) + ".bin", data: data, method: zip.Store})
	doc, err := Read(archive, testLimits)
	if err != nil || len(doc.Assets) != 1 || doc.Assets[0].Kept || doc.Assets[0].Type != "application/octet-stream" {
		t.Fatalf("Read() = %+v, %v", doc.Assets, err)
	}
}

func TestDocumentFormat2IsRefused(t *testing.T) {
	doc := []byte(`{"format":2,"schema":1}`)
	if err := CheckDocument(doc); CodeOf(err) != CodeNewer {
		t.Fatalf("CheckDocument() = %v, want docs-newer", err)
	}
	if _, err := Write(doc, nil, testLimits); CodeOf(err) != CodeNewer {
		t.Fatalf("Write() = %v, want docs-newer", err)
	}
}

func TestAssetTypeForExt(t *testing.T) {
	for ext, class := range map[string]Class{"png": ClassImage, "mp4": ClassMedia, "flac": ClassMedia, "bin": ClassFile} {
		if _, got, ok := AssetTypeForExt(ext); !ok || got != class {
			t.Errorf("AssetTypeForExt(%q) = %v, %v", ext, got, ok)
		}
	}
	for _, ext := range []string{"svg", "html", "mov", "aac", ""} {
		if _, _, ok := AssetTypeForExt(ext); ok {
			t.Errorf("AssetTypeForExt(%q) is known", ext)
		}
	}
}

func TestAddOrGetKeepsTheStoredType(t *testing.T) {
	s := NewStore()
	data := pngBytes(5)
	bin := Asset{ID: AssetID(data), Ext: "bin", Type: "application/octet-stream", Data: data}
	if _, existed, err := s.AddOrGet(bin, 1<<20); existed || err != nil {
		t.Fatalf("first AddOrGet = %v, %v", existed, err)
	}
	got, existed, err := s.AddOrGet(newAsset(t, data), 1<<20)
	if !existed || err != nil || got.Ext != "bin" {
		t.Fatalf("second AddOrGet = %+v, %v, %v, want the stored asset", got, existed, err)
	}
}

func FuzzReadMedia(f *testing.F) {
	archive, _ := Write([]byte(goodDoc), mediaAssets(&testing.T{}), testLimits)
	f.Add(archive)
	f.Add(archive[:len(archive)/2])
	lim := Limits{MaxEntries: 50, MaxDocumentBytes: 1 << 16, MaxTotalBytes: 1 << 20}
	f.Fuzz(func(t *testing.T, data []byte) {
		doc, err := Read(data, lim)
		if err != nil {
			return
		}
		again, err := Write(doc.JSON, doc.Assets, lim)
		if err != nil {
			t.Fatalf("Write() of a file that Read accepts: %v", err)
		}
		if _, err := Read(again, lim); err != nil {
			t.Fatalf("Read() of a file that Write made: %v", err)
		}
	})
}

func FuzzSniffMedia(f *testing.F) {
	for _, a := range mediaAssets(&testing.T{}) {
		f.Add(a.Data)
	}
	f.Add([]byte("\xff\xfb\x90\x00"))
	f.Add([]byte("\x00\x00\x00\x18ftyp"))
	f.Fuzz(func(t *testing.T, data []byte) {
		typ, ok := SniffMedia(data)
		if !ok {
			return
		}
		if _, class, known := AssetTypeForExt(typ.Ext); !known || class != ClassMedia {
			t.Fatalf("SniffMedia() = %v, which is no media type", typ)
		}
		if again, ok := SniffMedia(data[:min(len(data), 64)]); typ.Ext != "webm" && (!ok || again != typ) {
			t.Fatalf("SniffMedia() of the first 64 bytes = %v, %v, want %v", again, ok, typ)
		}
	})
}
