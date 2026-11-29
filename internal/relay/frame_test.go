package relay

import (
	"bytes"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestUintVectors(t *testing.T) {
	cases := []struct {
		v   uint64
		enc []byte
	}{
		{0, []byte{0}},
		{127, []byte{0x7f}},
		{128, []byte{0x80, 0x01}},
		{300, []byte{0xac, 0x02}},
		{maxUint, []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f}},
	}
	for _, c := range cases {
		if got := appendUint(nil, c.v); !bytes.Equal(got, c.enc) {
			t.Errorf("encode %d: % x, want % x", c.v, got, c.enc)
		}
		d := &decoder{b: c.enc}
		if got := d.uint(); got != c.v || d.err != nil || len(d.b) != 0 {
			t.Errorf("decode % x: %d, %v", c.enc, got, d.err)
		}
	}
}

func TestUintRejects(t *testing.T) {
	bad := map[string][]byte{
		"empty":         {},
		"truncated":     {0x80},
		"above 2^53-1":  {0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10},
		"nine bytes":    {0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01},
		"all high bits": {0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff},
	}
	for name, b := range bad {
		d := &decoder{b: b}
		d.uint()
		if d.err == nil {
			t.Errorf("%s: no error", name)
		}
	}
}

func TestClientFrameRoundTrip(t *testing.T) {
	cases := []struct {
		name string
		enc  []byte
		want any
	}{
		{
			"join", encJoin(joinOpts{version: protocolVersion, token: "t", editor: "ed", schema: 3, epoch: "e", instance: "i", next: 9, counter: 4, hostVersion: "v", unsaved: 1}),
			&joinFrame{version: protocolVersion, token: "t", editor: "ed", schema: 3, epoch: "e", instance: "i", next: 9, counter: 4, hostVersion: "v", unsaved: true},
		},
		{"join empty", encJoin(joinOpts{version: protocolVersion}), &joinFrame{version: protocolVersion}},
		{"update", encUpdate(2, 3, []byte("abc")), &updateFrame{gen: 2, seq: 3, update: []byte("abc")}},
		{"update empty", encUpdate(1, 1, nil), &updateFrame{gen: 1, seq: 1, update: []byte{}}},
		{"awareness", encAwarenessFrame([]byte{1, 2}), &awarenessFrame{data: []byte{1, 2}}},
		{"seeded", encSeeded(7), &seededFrame{gen: 7}},
		{"snapshot", encSnapshot(1, 5, []byte("s")), &snapshotFrame{gen: 1, k: 5, state: []byte("s")}},
		{"ping", encPing(maxUint), &pingFrame{nonce: maxUint}},
		{"client error", encClientError(1, 2, "boom"), &clientErrorFrame{code: 1, index: 2, message: "boom"}},
	}
	for _, c := range cases {
		got, err := decodeClientFrame(c.enc)
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}
}

func TestClientFrameMalformed(t *testing.T) {
	valid := [][]byte{
		encJoin(joinOpts{version: protocolVersion, token: "tok", editor: "ed", schema: 1, epoch: "e", instance: "i", next: 1}),
		encUpdate(1, 1, []byte("abc")),
		encAwarenessFrame([]byte("abc")),
		encSnapshot(1, 1, []byte("abc")),
		encClientError(1, 1, "abc"),
		encSeeded(1),
		encPing(1),
	}
	for _, v := range valid {
		if _, err := decodeClientFrame(v); err != nil {
			t.Fatalf("valid frame % x: %v", v, err)
		}
		for n := 0; n < len(v); n++ {
			if _, err := decodeClientFrame(v[:n]); err == nil {
				t.Errorf("truncated to %d bytes of % x: no error", n, v)
			}
		}
		if _, err := decodeClientFrame(append(append([]byte{}, v...), 0)); err == nil {
			t.Errorf("trailing byte on % x: no error", v)
		}
	}

	bad := map[string][]byte{
		"empty":             {},
		"unknown type":      {99},
		"server type":       appendUint(nil, typeWelcome),
		"length too large":  append(appendUint(appendUint(appendUint(nil, typeUpdate), 1), 1), 0x05, 'a'),
		"token too long":    encJoin(joinOpts{version: protocolVersion, token: strings.Repeat("a", maxTokenBytes+1)}),
		"editor too long":   encJoin(joinOpts{version: protocolVersion, editor: strings.Repeat("a", maxEditorBytes+1)}),
		"epoch too long":    encJoin(joinOpts{version: protocolVersion, epoch: strings.Repeat("a", maxEpochBytes+1)}),
		"instance long":     encJoin(joinOpts{version: protocolVersion, instance: strings.Repeat("a", maxInstanceBytes+1)}),
		"invalid utf8":      encJoin(joinOpts{version: protocolVersion, editor: "\xff\xfe"}),
		"host version long": encJoin(joinOpts{version: protocolVersion, hostVersion: strings.Repeat("a", maxHostVersionBytes+1)}),
		"unsaved above one": encJoin(joinOpts{version: protocolVersion, unsaved: 2}),
		"overflow uint":     append([]byte{typePing}, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10),
	}
	for name, b := range bad {
		if _, err := decodeClientFrame(b); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	if _, err := decodeClientFrame(encJoin(joinOpts{version: protocolVersion, token: strings.Repeat("a", maxTokenBytes)})); err != nil {
		t.Errorf("token at the limit: %v", err)
	}
}

func checkFieldLimits(t *testing.T, got any) {
	t.Helper()
	switch fr := got.(type) {
	case *joinFrame:
		if len(fr.token) > maxTokenBytes || len(fr.editor) > maxEditorBytes || len(fr.epoch) > maxEpochBytes ||
			len(fr.instance) > maxInstanceBytes || len(fr.hostVersion) > maxHostVersionBytes {
			t.Fatalf("a field above its limit: %+v", fr)
		}
		if !utf8.ValidString(fr.token + fr.editor + fr.epoch + fr.instance + fr.hostVersion) {
			t.Fatalf("a field that is not UTF-8: %+v", fr)
		}
	case *clientErrorFrame:
		if len(fr.message) > maxClientErrorMessage || !utf8.ValidString(fr.message) {
			t.Fatalf("a bad message: %+v", fr)
		}
	}
}

func FuzzDecodeClientFrame(f *testing.F) {
	f.Add(encJoin(joinOpts{version: protocolVersion, token: "t", editor: "e", schema: 1, epoch: "x", instance: "y", next: 1}))
	f.Add(encUpdate(1, 1, []byte("abc")))
	f.Add(encAwarenessFrame([]byte{1, 1, 1, 2, 'h', 'i'}))
	f.Add(encSeeded(1))
	f.Add(encSnapshot(1, 2, []byte("s")))
	f.Add(encPing(3))
	f.Add(encClientError(1, 2, "m"))
	f.Add([]byte{})
	f.Add([]byte{0xff, 0xff, 0xff})
	over := func(n int) string { return strings.Repeat("a", n+1) }
	f.Add(encJoin(joinOpts{version: protocolVersion, token: over(maxTokenBytes)}))
	f.Add(encJoin(joinOpts{version: protocolVersion, editor: over(maxEditorBytes)}))
	f.Add(encJoin(joinOpts{version: protocolVersion, epoch: over(maxEpochBytes)}))
	f.Add(encJoin(joinOpts{version: protocolVersion, instance: over(maxInstanceBytes)}))
	f.Add(encJoin(joinOpts{version: protocolVersion, hostVersion: over(maxHostVersionBytes)}))
	f.Add(encJoin(joinOpts{version: protocolVersion, editor: "\xff"}))
	f.Add(encClientError(1, 2, over(maxClientErrorMessage)))
	f.Fuzz(func(t *testing.T, b []byte) {
		got, err := decodeClientFrame(b)
		if err != nil {
			if got != nil {
				t.Fatalf("result with error")
			}
			return
		}
		if got == nil {
			t.Fatalf("nil result without error")
		}
		checkFieldLimits(t, got)
		// A decoded update must encode and decode to the same value.
		if u, ok := got.(*updateFrame); ok {
			again, err := decodeClientFrame(encUpdate(u.gen, u.seq, u.update))
			if err != nil || !reflect.DeepEqual(again, got) {
				t.Fatalf("round trip failed: %v", err)
			}
		}
	})
}
