package relay

import (
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type rejectingVerifier struct{}

// Verify returns valid claims with an error: the relay must trust the error.
func (rejectingVerifier) Verify(raw string) (Claims, error) {
	c, _ := tokenVerifier{}.Verify(raw)
	return c, errors.New("rejected")
}

func TestJoinBadToken(t *testing.T) {
	h := newHarness(t, nil)
	c := h.connectOpts(joinOpts{token: "garbage"}, "x")
	c.wantClose(4401)

	h = newHarness(t, nil, func(r *Relay) { r.verifier = rejectingVerifier{} })
	c = h.connectOpts(joinOpts{token: tok("f", "u", true)}, "u")
	c.wantClose(4401)
}

func TestJoinInvalidClaims(t *testing.T) {
	h := newHarness(t, nil)
	for name, token := range map[string]string{
		"file id with slash":  "a/b;u;u;w",
		"empty file id":       ";u;u;w",
		"file id too long":    strings.Repeat("a", 65) + ";u;u;w",
		"empty user id":       "f;;u;w",
		"already expired":     "f;u;u;w;0",
		"file id with space":  "a b;u;u;w",
		"file id with accent": "é;u;u;w",
	} {
		c := h.connectOpts(joinOpts{token: token}, name)
		c.wantClose(4401)
	}
	if _, ok := h.rl.RoomInfo("f"); ok {
		t.Fatal("a refused JOIN created a room")
	}
	c, _ := h.join(strings.Repeat("a", 64), "u", false)
	_ = c
}

func TestJoinAuthTimeout(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.AuthTimeout = 100 * time.Millisecond })
	c := h.dialRaw().start()
	c.wantClose(4408)
}

func TestJoinWrongReplica(t *testing.T) {
	h := newHarness(t, nil, WithOwnershipCheck(func(f string) bool { return f == "mine" }))
	c := h.connect("other", "u", true)
	c.wantClose(4421)
	if _, ok := h.rl.RoomInfo("other"); ok {
		t.Fatal("room created for a file of another replica")
	}
	_, w := h.join("mine", "u", false)
	if w.state != 0 {
		t.Fatalf("state %d", w.state)
	}
}

func TestFirstFrameMustBeJoin(t *testing.T) {
	h := newHarness(t, nil)
	c := h.dialRaw().start()
	c.send(encPing(1))
	c.wantClose(4400)

	c = h.dialRaw().start()
	c.send(encUpdate(1, 1, nil))
	c.wantClose(4400)
}

func TestTextMessageClosesWith4400(t *testing.T) {
	h := newHarness(t, nil)
	c := h.dialRaw().start()
	join := encJoin(joinOpts{version: protocolVersion, token: tok("f", "u", true), editor: "ed", schema: 1})
	if err := c.ws.Write(t.Context(), websocket.MessageText, join); err != nil {
		t.Fatal(err)
	}
	c.wantClose(4400)
}

func TestMalformedAndUnexpectedFramesClose(t *testing.T) {
	h := newHarness(t, nil)
	for name, frame := range map[string][]byte{
		"second join":      encJoin(joinOpts{version: protocolVersion, token: tok("f", "u", true)}),
		"trailing bytes":   append(encPing(1), 9),
		"truncated update": encUpdate(1, 1, []byte("abc"))[:4],
		"bad awareness":    encAwarenessFrame([]byte{9, 9}),
	} {
		c, _ := h.join("f-"+strings.ReplaceAll(name, " ", "-"), "u", false)
		c.send(frame)
		c.wantClose(4400)
	}
}

func TestJoinWelcomeForEmptyRoom(t *testing.T) {
	h := newHarness(t, nil)
	_, w := h.join("f", "reader", false)
	if w.canWrite || w.state != 0 || w.resume || w.epoch != "" || w.instance == "" {
		t.Fatalf("welcome %+v", w)
	}
	_, w2 := h.join("f", "reader2", false)
	if w2.instance != w.instance {
		t.Fatal("instance changed inside a room")
	}
}

func TestVersionGate(t *testing.T) {
	h := newHarness(t, nil)

	c := h.connectOpts(joinOpts{version: protocolVersion + 1, token: tok("v", "u", true)}, "next")
	c.wantClose(4426)
	c = h.dialRaw().start()
	c.send(encJoin(joinOpts{version: 0, token: tok("v", "u", true)}))
	c.wantClose(4426)

	w1 := h.connectOpts(joinOpts{token: tok("g", "w1", true), editor: "tiptap", schema: 2}, "w1")
	expect[sWelcome](w1)
	expect[sSeedRequest](w1)
	if in := h.info("g"); in.Editor != "tiptap" || in.Schema != 2 {
		t.Fatalf("room record %+v", in)
	}

	c = h.connectOpts(joinOpts{token: tok("g", "other", false), editor: "other", schema: 2}, "other")
	c.wantClose(4409)
	c = h.connectOpts(joinOpts{token: tok("g", "old", true), editor: "tiptap", schema: 1}, "old")
	c.wantClose(4426)
	c = h.connectOpts(joinOpts{token: tok("g", "oldr", false), editor: "tiptap", schema: 1}, "oldr")
	c.wantClose(4426)

	eq := h.connectOpts(joinOpts{token: tok("g", "eq", false), editor: "tiptap", schema: 2}, "eq")
	expect[sWelcome](eq)

	// A reader with a higher schema does not raise the room schema.
	rd := h.connectOpts(joinOpts{token: tok("g", "rd", false), editor: "tiptap", schema: 5}, "rd")
	expect[sWelcome](rd)
	if in := h.info("g"); in.Schema != 2 {
		t.Fatalf("schema %d", in.Schema)
	}

	// A writer with a higher schema raises it and closes the lower ones.
	w3 := h.connectOpts(joinOpts{token: tok("g", "w3", true), editor: "tiptap", schema: 3}, "w3")
	expect[sWelcome](w3)
	w1.wantClose(4426)
	eq.wantClose(4426)
	if in := h.info("g"); in.Schema != 3 {
		t.Fatalf("schema %d", in.Schema)
	}
	if r := expect[sReset](rd); r.gen != 2 || r.state != 1 {
		t.Fatalf("reset %+v", r)
	}
	rd.send(encPing(1))
	expect[sPong](rd)
}

func TestRoomFull(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxConnsPerRoom = 2 })
	h.join("f", "a", false)
	h.join("f", "b", false)
	c := h.connect("f", "c", false)
	c.wantClose(1013)
	if in := h.info("f"); in.Conns != 2 {
		t.Fatalf("conns %d", in.Conns)
	}
}

func TestUserConnsLimit(t *testing.T) {
	h := newHarness(t, nil)
	for i := range DefaultConfig().MaxConnsPerUser {
		h.join("f", "a", false)
		if in := h.info("f"); in.Conns != i+1 {
			t.Fatalf("conns %d, want %d", in.Conns, i+1)
		}
	}
	extra := h.connect("f", "a", false)
	extra.wantClose(1013)
	h.join("f", "b", false)
	if in := h.info("f"); in.Conns != DefaultConfig().MaxConnsPerUser+1 {
		t.Fatalf("conns %d", in.Conns)
	}
}

func TestOriginCheck(t *testing.T) {
	h := newHarness(t, nil)
	hdr := http.Header{"Origin": {"https://evil.example"}}
	ctx := t.Context()
	_, resp, err := websocket.Dial(ctx, "ws://relay/ws", &websocket.DialOptions{HTTPClient: h.http, HTTPHeader: hdr})
	if err == nil {
		t.Fatal("cross origin upgrade accepted")
	}
	if resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("response %v", resp)
	}

	h2 := newHarness(t, func(c *Config) { c.OriginPatterns = []string{"good.example"} })
	ws, _, err := websocket.Dial(ctx, "ws://relay/ws", &websocket.DialOptions{HTTPClient: h2.http, HTTPHeader: http.Header{"Origin": {"https://good.example"}}})
	if err != nil {
		t.Fatalf("allowed origin refused: %v", err)
	}
	_ = ws.CloseNow()
}

func TestNoTokenInLogs(t *testing.T) {
	var buf syncBuffer
	h := newHarness(t, nil, WithLogger(debugLogger(&buf)))
	secret := "SECRET-TOKEN-VALUE"
	c := h.connectOpts(joinOpts{token: secret}, "bad")
	c.wantClose(4401)
	good := "f;u;u;w;"
	c2 := h.connectOpts(joinOpts{token: good + "60000"}, "good")
	expect[sWelcome](c2)
	expect[sSeedRequest](c2)
	c2.update([]byte("SECRET-UPDATE-BYTES"))
	c2.send(encSeeded(1))
	c2.replay()
	c2.close()
	eventually(t, "leave", func() bool { return h.info("f").Conns == 0 })
	if s := buf.String(); strings.Contains(s, secret) || strings.Contains(s, "SECRET-UPDATE") || strings.Contains(s, good) {
		t.Fatalf("log holds secret data:\n%s", s)
	}
}

func TestPingPong(t *testing.T) {
	h := newHarness(t, nil)
	c, _ := h.join("f", "r", false)
	c.send(encPing(12345))
	if p := expect[sPong](c); p.nonce != 12345 {
		t.Fatalf("nonce %d", p.nonce)
	}
}

func TestClientErrorIsCounted(t *testing.T) {
	h := newHarness(t, nil)
	c, _ := h.join("f", "r", false)
	c.send(encClientError(1, 7, "bad update"))
	eventually(t, "count", func() bool { return h.info("f").ClientErrors == 1 })
	c.send(encPing(1))
	expect[sPong](c)
}

func (c *client) close() { _ = c.ws.CloseNow() }

func TestJoinEditorOfTheSessionIsEnforced(t *testing.T) {
	h := newHarness(t, nil)
	c := h.connectOpts(joinOpts{token: "f;u;u;w;3600000;tiptap", editor: "other"}, "u")
	c.wantClose(4409)
	if _, ok := h.rl.RoomInfo("f"); ok {
		t.Fatal("room created by a JOIN with the wrong editor")
	}
	c = h.connectOpts(joinOpts{token: "f;u;u;w;3600000;tiptap", editor: "tiptap"}, "u")
	expect[sWelcome](c)
	if got := h.info("f").Editor; got != "tiptap" {
		t.Fatalf("room editor = %q, want tiptap", got)
	}
}
