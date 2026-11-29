package relay

import (
	"bytes"
	"encoding/json"
	"reflect"
	"testing"
)

func TestAwarenessRoundTrip(t *testing.T) {
	in := []awarenessEntry{
		{id: 1, clock: 2, state: []byte(`{"a":1}`)},
		{id: 1 << 40, clock: 0, state: nil},
	}
	got, err := decodeAwareness(encodeAwareness(in), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	want := []awarenessEntry{in[0], {id: 1 << 40, clock: 0, state: []byte("null")}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestAwarenessMalformed(t *testing.T) {
	good := encodeAwareness([]awarenessEntry{{id: 1, clock: 1, state: []byte("{}")}})
	for n := 0; n < len(good); n++ {
		if _, err := decodeAwareness(good[:n], 1<<20); err == nil {
			t.Errorf("truncated to %d: no error", n)
		}
	}
	bad := map[string][]byte{
		"trailing":      append(append([]byte{}, good...), 0),
		"count bomb":    {0xff, 0xff, 0xff, 0x0f},
		"count too big": {2, 1, 1, 2, '{', '}'},
		"invalid utf8":  {1, 1, 1, 2, 0xff, 0xfe},
	}
	for name, b := range bad {
		if _, err := decodeAwareness(b, 1<<20); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
}

func TestRewriteAwarenessState(t *testing.T) {
	user := awarenessUser{ID: "u1", Name: "Ann"}
	out, remove, ok := rewriteAwarenessState([]byte(`{"cursor":{"a":1},"user":{"id":"evil","name":"x"},"extra":[1,2]}`), user, 1024)
	if !ok || remove {
		t.Fatalf("ok=%v remove=%v", ok, remove)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(out, &m); err != nil {
		t.Fatal(err)
	}
	if string(m["user"]) != `{"id":"u1","name":"Ann"}` || string(m["cursor"]) != `{"a":1}` || string(m["extra"]) != `[1,2]` {
		t.Fatalf("got %s", out)
	}

	if _, remove, ok := rewriteAwarenessState([]byte(" null "), user, 1024); !ok || !remove {
		t.Fatalf("null: ok=%v remove=%v", ok, remove)
	}
	for _, raw := range []string{`[1]`, `7`, `"x"`, `{`, ``, `{"user":1} x`} {
		if _, _, ok := rewriteAwarenessState([]byte(raw), user, 1024); ok {
			t.Errorf("%q accepted", raw)
		}
	}
	if _, _, ok := rewriteAwarenessState(bytes.Repeat([]byte(" "), 2000), user, 1024); ok {
		t.Error("oversized state accepted")
	}
	if _, _, ok := rewriteAwarenessState([]byte(`{"a":"`+string(bytes.Repeat([]byte("x"), 1000))+`"}`), user, 1024); ok {
		t.Error("state above the limit after the rewrite accepted")
	}
}

func FuzzDecodeAwareness(f *testing.F) {
	f.Add(encodeAwareness([]awarenessEntry{{id: 1, clock: 1, state: []byte(`{"a":1}`)}}))
	f.Add(encodeAwareness([]awarenessEntry{{id: 5, clock: 9}}))
	f.Add([]byte{})
	f.Add([]byte{0xff, 0xff, 0xff, 0xff, 0x0f})
	f.Fuzz(func(t *testing.T, b []byte) {
		entries, err := decodeAwareness(b, 1<<20)
		if err != nil {
			return
		}
		again, err := decodeAwareness(encodeAwareness(entries), 1<<20)
		if err != nil || len(again) != len(entries) {
			t.Fatalf("round trip failed: %v", err)
		}
		for i := range entries {
			if again[i].id != entries[i].id || again[i].clock != entries[i].clock {
				t.Fatalf("entry %d changed", i)
			}
		}
	})
}

func FuzzRewriteAwarenessState(f *testing.F) {
	f.Add([]byte(`{"user":{"id":"x"},"a":1}`))
	f.Add([]byte(`null`))
	f.Add([]byte(`[`))
	f.Fuzz(func(t *testing.T, raw []byte) {
		user := awarenessUser{ID: "u", Name: "n"}
		out, remove, ok := rewriteAwarenessState(raw, user, 4096)
		if !ok || remove {
			return
		}
		var m struct {
			User awarenessUser `json:"user"`
		}
		if err := json.Unmarshal(out, &m); err != nil || m.User != user {
			t.Fatalf("user not set in %q: %v", out, err)
		}
	})
}
