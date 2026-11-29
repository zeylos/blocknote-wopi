package docsfile

import (
	"archive/zip"
	"bytes"
	"strings"
	"testing"
)

func entryBytes(t *testing.T, archive []byte) map[string][]byte {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string][]byte{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		var b bytes.Buffer
		if _, err := b.ReadFrom(rc); err != nil {
			t.Fatal(err)
		}
		rc.Close()
		out[f.Name] = b.Bytes()
	}
	return out
}

func TestKeptAssetsSurviveLoadAndSaveCycles(t *testing.T) {
	good := newAsset(t, pngSized(40, 30))
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`)
	svgID := AssetID(svg)
	big := pngSized(20000, 20000)
	bigID := AssetID(big)
	unused := pngSized(20000, 20001)
	unusedID := AssetID(unused)
	document := `{"format":1,"blocks":["asset:` + good.ID + `","asset:` + svgID + `","asset:` + bigID + `"]}`
	lim := UniformLimits(4 << 20)
	codec := NewCodec(4<<20, 1<<20, 1<<20, 0)
	host := buildZip(t,
		plain(InfoName, []byte(goodInfo)),
		plain(DocumentName, []byte(document)),
		tentry{name: "assets/" + good.ID + ".png", data: good.Data, method: zip.Store},
		tentry{name: "assets/" + svgID + ".svg", data: svg, method: zip.Store},
		tentry{name: "assets/" + bigID + ".png", data: big, method: zip.Store},
		tentry{name: "assets/" + unusedID + ".png", data: unused, method: zip.Store},
	)
	for cycle := range 3 {
		doc, assets, err := codec.Unpack(host)
		if err != nil {
			t.Fatalf("cycle %d: Unpack() error = %v", cycle, err)
		}
		store := NewStore()
		store.Merge(assets)
		if _, ok := store.Get(svgID); ok {
			t.Fatalf("cycle %d: the store serves the kept SVG", cycle)
		}
		if _, ok := store.Get(bigID); ok {
			t.Fatalf("cycle %d: the store serves the kept large image", cycle)
		}
		if _, ok := store.Get(good.ID); !ok {
			t.Fatalf("cycle %d: the store lacks the good image", cycle)
		}
		want := int64(len(good.Data) + len(svg) + len(big))
		if cycle == 0 {
			want += int64(len(unused))
		}
		if got := store.Bytes(); got != want {
			t.Fatalf("cycle %d: store bytes = %d, want %d", cycle, got, want)
		}
		packed, missing, err := codec.Pack(doc, store)
		if err != nil || len(missing) != 0 {
			t.Fatalf("cycle %d: Pack() = %v, %v", cycle, missing, err)
		}
		if _, err := Read(packed, lim); err != nil {
			t.Fatalf("cycle %d: Read() of the output error = %v", cycle, err)
		}
		got := entryBytes(t, packed)
		if len(got) != 5 {
			t.Fatalf("cycle %d: the output has %d entries, want 5", cycle, len(got))
		}
		if _, ok := got["assets/"+unusedID+".png"]; ok {
			t.Fatalf("cycle %d: the output holds an entry that the document does not name", cycle)
		}
		for name, data := range map[string][]byte{
			"assets/" + good.ID + ".png": good.Data,
			"assets/" + svgID + ".svg":   svg,
			"assets/" + bigID + ".png":   big,
		} {
			if !bytes.Equal(got[name], data) {
				t.Fatalf("cycle %d: the entry %s is not equal", cycle, name)
			}
		}
		host = packed
	}
}

func TestKeptAssetNeedsTheReferenceToSurvive(t *testing.T) {
	big := pngSized(20000, 20000)
	host := buildZip(t, goodEntries(tentry{name: "assets/" + AssetID(big) + ".png", data: big, method: zip.Store})...)
	codec := NewCodec(4<<20, 1<<20, 1<<20, 0)
	doc, assets, err := codec.Unpack(host)
	if err != nil {
		t.Fatal(err)
	}
	store := NewStore()
	store.Merge(assets)
	packed, _, err := codec.Pack(doc, store)
	if err != nil {
		t.Fatal(err)
	}
	if got := entryBytes(t, packed); len(got) != 2 {
		t.Fatalf("the output has %d entries, want 2", len(got))
	}
}

func TestWriteRefusesAKeptAssetThatDoesNotMatchItsName(t *testing.T) {
	svg := []byte("<svg/>")
	cases := map[string]Asset{
		"wrong hash":    {ID: strings.Repeat("0", IDLen), Ext: "svg", Data: svg, Kept: true},
		"unknown ext":   {ID: AssetID(svg), Ext: "bmp", Data: svg, Kept: true},
		"path in ext":   {ID: AssetID(svg), Ext: "png/../x", Data: svg, Kept: true},
		"invalid id":    {ID: "x", Ext: "svg", Data: svg, Kept: true},
		"empty ext":     {ID: AssetID(svg), Data: svg, Kept: true},
		"upper-case id": {ID: strings.ToUpper(AssetID(svg)), Ext: "svg", Data: svg, Kept: true},
	}
	for name, a := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := Write([]byte(goodDoc), []Asset{a}, testLimits)
			wantCode(t, err, CodeInvalid)
		})
	}
}

func TestKeptAssetsCountForTheArchiveLimit(t *testing.T) {
	pad := append(pngSized(20000, 20000), make([]byte, 3<<10)...)
	host := buildZip(t, goodEntries(tentry{name: "assets/" + AssetID(pad) + ".png", data: pad, method: zip.Store})...)
	_, _, err := NewCodec(2<<10, 1<<10, 1<<10, 0).Unpack(host)
	wantCode(t, err, CodeTooLarge)
	doc, assets, err := NewCodec(1<<20, 1<<19, 1<<18, 0).Unpack(host)
	if err != nil || len(assets) != 1 || !assets[0].Kept {
		t.Fatalf("Unpack() = %s, %+v, %v, want one kept asset", doc, assets, err)
	}
	store := NewStore()
	store.Merge(assets)
	if store.Bytes() != int64(len(pad)) {
		t.Fatalf("store bytes = %d, want %d", store.Bytes(), len(pad))
	}
}

func TestMediaLimitIsTheSetValue(t *testing.T) {
	const mib = 1 << 20
	base := NewCodec(20*mib, mib, 20*mib, 1000)
	if got := base.MediaLimit(); got != 20*mib {
		t.Errorf("MediaLimit with no value = %d, want the image limit", got)
	}
	if got := NewCodec(20*mib, mib, 20*mib, 1000).WithMediaLimit(16 * mib).MediaLimit(); got != 16*mib {
		t.Errorf("MediaLimit with a value below the image limit = %d, want 16 MiB", got)
	}
}
