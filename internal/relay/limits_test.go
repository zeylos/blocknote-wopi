package relay

import (
	"bytes"
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func (h *harness) dialRawMaybe() *websocket.Conn {
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "ws://relay/ws", &websocket.DialOptions{HTTPClient: h.http})
	if err != nil {
		return nil
	}
	_ = ws.CloseNow()
	return ws
}

func TestUpdateTooLarge(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxFrameBytes = 1024 })
	w, _ := h.seedRoom("f", "w")
	w.update(bytes.Repeat([]byte("a"), 1024))
	w.ackAllLenient(1)
	w.update(bytes.Repeat([]byte("a"), 1025))
	w.wantClose(1009)

	// This frame is above the read limit. The library closes the socket while the
	// client still writes, so the close frame can be lost. A close with 1009 or a
	// dropped connection both prove the limit.
	w2, _, _ := h.joinLive("f", "w2", true)
	w2.seq++
	w2.sendQuiet(encUpdate(w2.gen, w2.seq, bytes.Repeat([]byte("a"), 8000)))
	if code := w2.waitClose(); code != 1009 && code != -1 {
		t.Fatalf("close code %d, want 1009 or a dropped connection", code)
	}
	eventually(t, "leave of w2", func() bool { return h.info("f").Conns == 0 })
}

func TestRoomTooLarge(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxRoomBytes = 2500; c.CompactBytes = 1 << 30 })
	w, _ := h.seedRoom("f", "w")
	w.update(bytes.Repeat([]byte("a"), 1000))
	w.update(bytes.Repeat([]byte("a"), 1000))
	w.update(bytes.Repeat([]byte("a"), 501))
	w.wantClose(1009)
	if in := h.info("f"); in.Bytes != 2000+2*entryOverhead {
		t.Fatalf("bytes %d", in.Bytes)
	}
}

func TestRateLimit(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.FrameRate = 0.0001; c.FrameBurst = 5 })
	c, _ := h.join("f", "r", false)
	// The JOIN took one token of the burst, so four pings pass and the fifth is refused.
	for i := 0; i < 4; i++ {
		c.send(encPing(uint64(i)))
		if p := expect[sPong](c); p.nonce != uint64(i) {
			t.Fatalf("nonce %d, want %d", p.nonce, i)
		}
	}
	c.sendQuiet(encPing(4))
	c.wantClose(4429)
}

func TestTokenExpiry(t *testing.T) {
	h := newHarness(t, nil)
	c := h.connectOpts(joinOpts{token: "f;u;u;r;300"}, "u")
	expect[sWelcome](c)
	start := time.Now()
	c.wantClose(4401)
	if time.Since(start) < 100*time.Millisecond {
		t.Fatal("closed too early")
	}
	eventually(t, "leave", func() bool { return h.info("f").Conns == 0 })
}

func TestSilentPeerIsClosedByPing(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.PingInterval = 50 * time.Millisecond
		c.PingTimeout = 100 * time.Millisecond
	})
	c := h.dialRaw()
	c.send(encJoin(joinOpts{version: protocolVersion, token: tok("f", "silent", false), editor: "ed", schema: 1}))
	eventually(t, "join", func() bool { return h.info("f").Conns == 1 })
	// The client never reads, so it never answers the ping.
	eventually(t, "ping close", func() bool { return h.info("f").Conns == 0 })
}

func TestResponsivePeerSurvivesPings(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.PingInterval = 20 * time.Millisecond
		c.PingTimeout = 500 * time.Millisecond
	})
	var pings atomic.Int32
	c := h.dialWith(&websocket.DialOptions{OnPingReceived: func(context.Context, []byte) bool {
		pings.Add(1)
		return true
	}})
	c.user = "r"
	c.send(encJoin(joinOpts{version: protocolVersion, token: tok("f", "r", false), editor: "ed", schema: 1}))
	c.start()
	expect[sWelcome](c)
	// The client answers each ping inside its read loop. The connection must stay open while pings arrive.
	eventually(t, "three pings", func() bool { return pings.Load() >= 3 })
	c.send(encPing(5))
	expect[sPong](c)
	if h.info("f").Conns != 1 {
		t.Fatal("the server closed a responsive peer")
	}
}
