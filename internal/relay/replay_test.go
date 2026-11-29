package relay

import (
	"bytes"
	"fmt"
	"testing"
	"time"
)

func TestLateJoinerGetsAllEntriesThenSynced(t *testing.T) {
	h := newHarness(t, nil)
	w, _ := h.seedRoom("f", "w", "a", "b")
	w.role()
	w.update([]byte("c"))
	eventually(t, "head", func() bool { return h.info("f").Head == 3 })
	c, _, entries := h.joinLive("f", "late", false)
	_ = c
	if p := payloads(entries); fmt.Sprint(p) != "[a b c]" {
		t.Fatalf("entries %v", p)
	}
	for i, e := range entries {
		if e.index != uint64(i) {
			t.Fatalf("index %d at %d", e.index, i)
		}
	}
	w.update([]byte("d"))
	if e := c.entry(); string(e.update) != "d" || e.index != 3 {
		t.Fatalf("live entry %+v", e)
	}
}

func TestSyncedNextIsHeadOfReplay(t *testing.T) {
	h := newHarness(t, nil)
	h.seedRoom("f", "w", "a", "b", "c")
	c, _ := h.join("f", "r", false)
	for {
		if s, ok := c.next().(sSynced); ok {
			if s.next != 3 {
				t.Fatalf("next %d", s.next)
			}
			return
		}
	}
}

func TestResume(t *testing.T) {
	h := newHarness(t, nil)
	w, w0 := h.seedRoom("f", "w", "a", "b")
	w.role()

	r, wr, entries := h.joinLive("f", "r", false)
	if len(entries) != 2 || wr.resume {
		t.Fatalf("first join %+v %d", wr, len(entries))
	}
	r.close()
	w.update([]byte("c"))
	w.update([]byte("d"))
	eventually(t, "head", func() bool { return h.info("f").Head == 4 })

	join := func(user string, o joinOpts) (sWelcome, []sEntry) {
		o.token = tok("f", user, false)
		c := h.connectOpts(o, user)
		wl := expect[sWelcome](c)
		if wl.state != 2 {
			t.Fatalf("state %d", wl.state)
		}
		return wl, c.replay()
	}
	good := joinOpts{epoch: w0.epoch, instance: w0.instance, next: 2}
	wl, es := join("r1", good)
	if !wl.resume || fmt.Sprint(payloads(es)) != "[c d]" || es[0].index != 2 {
		t.Fatalf("resume %+v %v", wl, payloads(es))
	}
	good.next = 4
	wl, es = join("r2", good)
	if !wl.resume || len(es) != 0 {
		t.Fatalf("resume at head %+v %v", wl, payloads(es))
	}

	cases := map[string]joinOpts{
		"other instance": {epoch: w0.epoch, instance: "zzz", next: 2},
		"other epoch":    {epoch: "zzz", instance: w0.instance, next: 2},
		"no local copy":  {},
		"next above":     {epoch: w0.epoch, instance: w0.instance, next: 5},
	}
	for name, o := range cases {
		wl, es := join("n-"+name, o)
		if wl.resume || len(es) != 4 || es[0].index != 0 {
			t.Errorf("%s: %+v, %d entries", name, wl, len(es))
		}
	}
}

func TestNoResumeBelowFloor(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.CompactEntries = 3 })
	w, w0 := h.seedRoom("f", "w", "a")
	w.role()
	b, _, _ := h.joinLive("f", "b", true)
	for i := 0; i < 4; i++ {
		b.update([]byte(fmt.Sprint(i)))
	}
	req := w.snapshotRequest()
	w.send(encSnapshot(w.gen, req.k, []byte("STATE")))
	eventually(t, "floor", func() bool { return h.info("f").Floor == req.k })

	c := h.connectOpts(joinOpts{token: tok("f", "r", false), epoch: w0.epoch, instance: w0.instance, next: 1}, "r")
	wl := expect[sWelcome](c)
	if wl.resume {
		t.Fatal("resume below the floor")
	}
	if st := expect[sState](c); st.k != req.k || string(st.state) != "STATE" {
		t.Fatalf("state %+v", st)
	}
}

func TestSlowReaderDoesNotBlockFastReader(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.CompactBytes = 1 << 30; c.CompactEntries = 1 << 20 })
	w, _ := h.seedRoom("f", "w")
	w.role()
	fast, _, _ := h.joinLive("f", "fast", false)

	// The slow reader joins and never reads.
	slow := h.dialRaw()
	slow.user = "slow"
	slow.send(encJoin(joinOpts{version: protocolVersion, token: tok("f", "slow", false), editor: "ed", schema: 1}))

	const n, size = 100, 32 << 10
	payload := bytes.Repeat([]byte("p"), size)
	for i := 0; i < n; i++ {
		w.update(payload)
	}
	for i := 0; i < n; i++ {
		if e := fast.entry(); e.index != uint64(i) || len(e.update) != size {
			t.Fatalf("entry %d: %+v", i, e.index)
		}
	}
	w.ackAllLenient(n)

	// The replay for the slow reader waits in the log, not in a queue. It completes when the reader reads.
	slow.start()
	expect[sWelcome](slow)
	// Some entries can follow SYNCED, because SYNCED holds the head at the join.
	got := 0
	for got < n {
		if e, ok := slow.next().(sEntry); ok {
			if e.index != uint64(got) {
				t.Fatalf("entry %d has index %d", got, e.index)
			}
			got++
		}
	}
}

func TestReplayIsSplitAcrossChunks(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.CompactBytes = 1 << 30; c.CompactEntries = 1 << 20 })
	w, _ := h.seedRoom("f", "w")
	w.role()
	const n = 700
	for i := 0; i < n; i++ {
		w.update([]byte(fmt.Sprint(i)))
	}
	w.ackAllLenient(n)
	_, _, entries := h.joinLive("f", "late", false)
	if len(entries) != n {
		t.Fatalf("%d entries", len(entries))
	}
	for i, e := range entries {
		if string(e.update) != fmt.Sprint(i) {
			t.Fatalf("entry %d is %q", i, e.update)
		}
	}
}

func TestSlowControlQueueDropsTheConnection(t *testing.T) {
	h := newHarness(t, nil)
	slow := h.dialRaw()
	slow.send(encJoin(joinOpts{version: protocolVersion, token: tok("f", "slow", false), editor: "ed", schema: 1}))
	eventually(t, "join", func() bool { return h.info("f").Conns == 1 })
	big := bytes.Repeat([]byte("x"), 1<<20)
	for i := 0; i < ctlQueueMax+40; i++ {
		h.rl.BroadcastToRoom("f", "ev", big)
	}
	eventually(t, "slow connection removed", func() bool { return h.info("f").Conns == 0 })
}

func TestQuietAfterReplay(t *testing.T) {
	h := newHarness(t, nil)
	h.seedRoom("f", "w", "a")
	c, _, _ := h.joinLive("f", "r", false)
	c.quiet(30 * time.Millisecond)
}
