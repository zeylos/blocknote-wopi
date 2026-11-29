package docsfile

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"errors"
	"runtime"
	"strings"
	"testing"
)

var hostileDocuments = map[string]string{
	"not json":         "this is not JSON",
	"empty":            "",
	"array":            "[1,2,3]",
	"no format":        `{"schema":1,"blocks":[]}`,
	"format 0":         `{"format":0}`,
	"format 7":         `{"format":7,"schema":1,"blocks":[]}`,
	"format text":      `{"format":"1"}`,
	"format float":     `{"format":1.5}`,
	"format huge":      `{"format":` + strings.Repeat("9", 1<<20) + `}`,
	"schema negative":  `{"format":1,"schema":-3}`,
	"schema text":      `{"format":1,"schema":"x"}`,
	"schema huge":      `{"format":1,"schema":` + strings.Repeat("9", 1<<20) + `}`,
	"deep nesting":     strings.Repeat("[", 20000) + strings.Repeat("]", 20000),
	"deep in envelope": `{"format":1,"blocks":` + strings.Repeat("[", 20000) + strings.Repeat("]", 20000) + `}`,
	"duplicate format": `{"format":1,"format":9}`,
	"trailing text":    `{"format":1} x`,
	"huge envelope":    `{"format":1,"pad":"` + strings.Repeat("x", 900<<10) + `"}`,
	"valid":            `{"format":1,"schema":4,"blocks":[]}`,
	"valid no schema":  `{"format":1}`,
}

func acceptable(name string) bool {
	return name == "valid" || name == "valid no schema" || name == "huge envelope"
}

// A file that Write produces is always a file that Read accepts.
func TestWriteNeverProducesAFileThatReadRefuses(t *testing.T) {
	lim := Limits{MaxEntries: 100, MaxDocumentBytes: 2 << 20, MaxTotalBytes: 8 << 20}
	for name, doc := range hostileDocuments {
		t.Run(name, func(t *testing.T) {
			archive, err := Write([]byte(doc), nil, UniformLimits(8<<20))
			if err != nil {
				if CodeOf(err) == "" {
					t.Fatalf("Write() error %v is no *Error", err)
				}
				if acceptable(name) {
					t.Fatalf("Write() refused an acceptable document: %v", err)
				}
				return
			}
			if _, err := Read(archive, lim); err != nil {
				t.Fatalf("Write() produced a file that Read refuses: %v", err)
			}
			if !acceptable(name) {
				t.Fatal("Write() accepted a hostile document")
			}
		})
	}
}

func TestCheckDocumentCodes(t *testing.T) {
	for doc, want := range map[string]string{
		`{"format":1}`: "", `{"format":2}`: CodeNewer, `{"format":0}`: CodeInvalid, ``: CodeInvalid, `x`: CodeInvalid,
	} {
		if got := CodeOf(CheckDocument([]byte(doc))); got != want {
			t.Errorf("CheckDocument(%q) code = %q, want %q", doc, got, want)
		}
	}
}

func TestPackRefusesAStoreThatIsNotLoaded(t *testing.T) {
	c := NewCodec(1<<20, 1<<19, 1<<18, 0)
	_, _, err := c.Pack([]byte(`{"format":1}`), NewStore())
	if !errors.Is(err, ErrStoreNotLoaded) {
		t.Fatalf("Pack() error = %v, want ErrStoreNotLoaded", err)
	}
	if _, _, err := c.Pack([]byte(`not json`), NewStore()); CodeOf(err) != CodeInvalid {
		t.Fatalf("Pack() of a bad document error = %v, want docs-invalid", err)
	}
}

// centralBomb writes one empty local entry and n central entries that all point to it.
func centralBomb(n int) []byte {
	var buf bytes.Buffer
	le := binary.LittleEndian
	w16 := func(v uint16) { _ = binary.Write(&buf, le, v) }
	w32 := func(v uint32) { _ = binary.Write(&buf, le, v) }
	w32(0x04034b50)
	for _, v := range []uint16{20, 0, 0, 0, 1<<5 | 1} {
		w16(v)
	}
	w32(0)
	w32(0)
	w32(0)
	w16(1)
	w16(0)
	buf.WriteString("x")
	cdStart := buf.Len()
	for range n {
		w32(0x02014b50)
		for _, v := range []uint16{20, 20, 0, 0, 0, 1<<5 | 1} {
			w16(v)
		}
		w32(0)
		w32(0)
		w32(0)
		for range 5 {
			w16(0)
		}
		w32(0)
		w32(0)
	}
	cdSize := buf.Len() - cdStart
	w32(0x06054b50)
	w16(0)
	w16(0)
	w16(uint16(n))
	w16(uint16(n))
	w32(uint32(cdSize))
	w32(uint32(cdStart))
	w16(0)
	return buf.Bytes()
}

// The central directory is bounded before archive/zip builds one File for each entry.
func TestReadBoundsTheCentralDirectory(t *testing.T) {
	prod := Limits{MaxEntries: MaxEntries, MaxDocumentBytes: 50 << 20, MaxTotalBytes: 100 << 20}
	for _, n := range []int{10_001, 500_000, 2_200_000} {
		data := centralBomb(n)
		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		_, err := Read(data, prod)
		runtime.ReadMemStats(&after)
		alloc := (after.TotalAlloc - before.TotalAlloc) >> 20
		t.Logf("%d central entries, archive %d MiB: %v, allocated %d MiB", n, len(data)>>20, err, alloc)
		if CodeOf(err) != CodeTooLarge {
			t.Errorf("%d entries: error = %v, want docs-too-large", n, err)
		}
		if alloc > 24 {
			t.Errorf("%d entries: Read allocated %d MiB, want at most 24 MiB", n, alloc)
		}
	}
}

func TestReadAcceptsTheLimitOfEntries(t *testing.T) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, _ := zw.Create(InfoName)
	_, _ = w.Write([]byte(goodInfo))
	w, _ = zw.Create(DocumentName)
	_, _ = w.Write([]byte(goodDoc))
	for i := 2; i < 100; i++ {
		w, _ = zw.Create("assets/" + strings.Repeat("a", 32) + "." + strings.Repeat("x", i))
		_, _ = w.Write(nil)
	}
	_ = zw.Close()
	if _, err := Read(buf.Bytes(), Limits{MaxEntries: 100, MaxDocumentBytes: 1 << 20, MaxTotalBytes: 1 << 20}); err != nil {
		t.Fatalf("Read() of 100 entries error = %v", err)
	}
}

// Referenced does not allocate for each text that only looks like a reference.
func TestReferencedAllocatesLittleForJunk(t *testing.T) {
	junk := bytes.Repeat([]byte("asset:"), 5<<20)
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	got := Referenced(junk)
	runtime.ReadMemStats(&after)
	if len(got) != 0 || (after.TotalAlloc-before.TotalAlloc)>>20 > 4 {
		t.Fatalf("Referenced() = %d ids, allocated %d MiB", len(got), (after.TotalAlloc-before.TotalAlloc)>>20)
	}
}
