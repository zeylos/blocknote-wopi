package relay

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func wantSeedAckAndSynced(t *testing.T, c *client) {
	got := map[string]bool{}
	for len(got) < 2 {
		switch f := c.next().(type) {
		case sAck:
			if f.seq == 2 {
				got["ack"] = true
			}
		case sSynced:
			if f.next != 2 {
				t.Fatalf("synced %+v", f)
			}
			got["synced"] = true
		default:
			t.Fatalf("unexpected %T", f)
		}
	}
}

func TestSeedOneWriter(t *testing.T) {
	h := newHarness(t, nil)
	c, w := h.join("f", "w", true)
	if !w.canWrite || w.state != 1 || w.gen != 1 || len(w.epoch) != 32 || w.resume {
		t.Fatalf("welcome %+v", w)
	}
	if sr := expect[sSeedRequest](c); sr.gen != 1 {
		t.Fatalf("seed request %+v", sr)
	}
	c.update([]byte("u0"))
	c.update([]byte("u1"))
	c.send(encSeeded(1))
	wantSeedAckAndSynced(t, c)
	in := h.info("f")
	if in.State != "live" || in.Head != 2 || in.Gen != 1 || in.Epoch != w.epoch {
		t.Fatalf("info %+v", in)
	}

	checkLateJoinerGetsSeed(t, h, w)
}

func checkLateJoinerGetsSeed(t *testing.T, h *harness, w sWelcome) {
	late, w2, entries := h.joinLive("f", "late", false)
	_ = late
	if w2.epoch != w.epoch || w2.gen != 1 || w2.resume || w2.instance != w.instance {
		t.Fatalf("welcome %+v", w2)
	}
	if p := payloads(entries); len(p) != 2 || p[0] != "u0" || p[1] != "u1" || entries[1].index != 1 {
		t.Fatalf("entries %v", p)
	}
}

func TestSeedConcurrentWritersHaveOneSeeder(t *testing.T) {
	h := newHarness(t, nil)
	const rounds, writers = 60, 6
	for round := 0; round < rounds; round++ {
		file := fmt.Sprintf("race%d", round)
		var seedRequests atomic.Int32
		var wg sync.WaitGroup
		start := make(chan struct{})
		for i := 0; i < writers; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				<-start
				c, w := h.join(file, fmt.Sprintf("w%d", i), true)
				if w.state == 2 {
					c.replay()
					return
				}
				for {
					switch f := c.next().(type) {
					case sSeedRequest:
						seedRequests.Add(1)
						c.update([]byte("seed"))
						c.send(encSeeded(f.gen))
					case sSynced:
						return
					case sReset, sAck, sEntry, sState, sRole:
					default:
						t.Errorf("unexpected %T", f)
						return
					}
				}
			}(i)
		}
		close(start)
		wg.Wait()
		if n := seedRequests.Load(); n != 1 {
			t.Fatalf("round %d: %d seed requests", round, n)
		}
		if in := h.info(file); in.State != "live" || in.Gen != 1 || in.Head != 1 {
			t.Fatalf("round %d: info %+v", round, in)
		}
	}
}

func TestSeederLeavesBeforeSeeded(t *testing.T) {
	h := newHarness(t, nil)
	a, wa := h.join("f", "a", true)
	expect[sSeedRequest](a)
	b, wb := h.join("f", "b", true)
	if wb.state != 1 || wb.gen != wa.gen || wb.epoch != wa.epoch {
		t.Fatalf("welcome b %+v", wb)
	}
	reader, wr := h.join("f", "r", false)
	if wr.state != 1 {
		t.Fatalf("reader welcome %+v", wr)
	}

	a.update([]byte("partial"))
	a.close()

	r := expect[sReset](b)
	if r.gen != 2 || r.state != 1 || r.epoch == wa.epoch {
		t.Fatalf("reset %+v", r)
	}
	if sr := expect[sSeedRequest](b); sr.gen != 2 {
		t.Fatalf("seed request %+v", sr)
	}
	r = expect[sReset](reader)
	if r.gen != 2 {
		t.Fatalf("reader reset %+v", r)
	}
	b.gen = 2
	b.update([]byte("from-b"))
	b.send(encSeeded(2))
	b.replay()
	if r := expect[sReset](reader); r.state != 2 || r.gen != 2 {
		t.Fatalf("reader reset %+v", r)
	}
	if p := payloads(reader.replay()); len(p) != 1 || p[0] != "from-b" {
		t.Fatalf("replay %v", p)
	}
}

func TestSeedTimeout(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SeedTimeout = 150 * time.Millisecond })
	a, _ := h.join("f", "a", true)
	expect[sSeedRequest](a)
	b, _ := h.join("f", "b", true)
	a.wantClose(4408)
	if r := expect[sReset](b); r.gen != 2 || r.state != 1 {
		t.Fatalf("reset %+v", r)
	}
	if sr := expect[sSeedRequest](b); sr.gen != 2 {
		t.Fatalf("seed request %+v", sr)
	}
	// The seed of b also times out. No writer is left, so the room is solo.
	b.wantClose(4408)
	eventually(t, "solo", func() bool { return h.info("f").State == "solo" })
}

func TestSeedTimeoutWithReaderGoesSolo(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SeedTimeout = 100 * time.Millisecond })
	a, _ := h.join("f", "a", true)
	expect[sSeedRequest](a)
	r, _ := h.join("f", "r", false)
	a.wantClose(4408)
	if rst := expect[sReset](r); rst.state != 0 || rst.gen != 2 || rst.epoch != "" {
		t.Fatalf("reset %+v", rst)
	}
}

func TestEmptySeed(t *testing.T) {
	h := newHarness(t, nil)
	h.seedRoom("f", "a")
	if in := h.info("f"); in.State != "live" || in.Head != 0 {
		t.Fatalf("info %+v", in)
	}
	_, _, entries := h.joinLive("f", "late", false)
	if len(entries) != 0 {
		t.Fatalf("entries %v", entries)
	}
}

func TestUpdatesOfNonSeederDuringSeedAreDropped(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.join("f", "a", true)
	expect[sSeedRequest](a)
	b, _ := h.join("f", "b", true)
	b.update([]byte("intruder"))
	// The PONG proves that the server handled the update of b before the SEEDED of a.
	b.send(encPing(1))
	expect[sPong](b)
	a.update([]byte("seed"))
	a.send(encSeeded(a.gen))
	a.replay()

	if r := expect[sReset](b); r.state != 2 {
		t.Fatalf("reset %+v", r)
	}
	if p := payloads(b.replay()); len(p) != 1 || p[0] != "seed" {
		t.Fatalf("replay %v", p)
	}
	// No ACK for the dropped update. The next update has seq 2 and is accepted.
	b.update([]byte("after"))
	if ack := expect[sAck](b); ack.seq != 2 {
		t.Fatalf("ack %+v", ack)
	}
	a.role()
	if e := expect[sEntry](a); string(e.update) != "after" || e.index != 1 {
		t.Fatalf("entry %+v", e)
	}
}

func TestSeededFromNonSeederOrWrongGenIsIgnored(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.join("f", "a", true)
	expect[sSeedRequest](a)
	b, _ := h.join("f", "b", true)
	b.send(encSeeded(b.gen))
	a.send(encSeeded(a.gen + 5))
	a.send(encPing(1))
	expect[sPong](a)
	if in := h.info("f"); in.State != "waiting" {
		t.Fatalf("state %s", in.State)
	}
	a.send(encSeeded(a.gen))
	a.replay()
	if in := h.info("f"); in.State != "live" {
		t.Fatalf("state %s", in.State)
	}
}

func TestSeededFromReaderCountsAsViolation(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxViolations = 2 })
	a, _ := h.join("f", "a", true)
	expect[sSeedRequest](a)
	r, _ := h.join("f", "r", false)
	r.send(encSeeded(r.gen))
	r.send(encSeeded(r.gen))
	r.wantClose(4403)
	if in := h.info("f"); in.State != "waiting" {
		t.Fatalf("state %s", in.State)
	}
}

func TestReadersOnlyRoom(t *testing.T) {
	h := newHarness(t, nil)
	r1, w1 := h.join("f", "r1", false)
	r2, _ := h.join("f", "r2", false)
	if w1.state != 0 {
		t.Fatalf("state %d", w1.state)
	}
	r1.quiet(50 * time.Millisecond)

	w, _ := h.join("f", "w", true)
	if sr := expect[sSeedRequest](w); sr.gen != 1 {
		t.Fatalf("seed request %+v", sr)
	}
	var epoch string
	for _, r := range []*client{r1, r2} {
		rs := expect[sReset](r)
		if rs.gen != 1 || rs.state != 1 || len(rs.epoch) != 32 {
			t.Fatalf("reset %+v", rs)
		}
		epoch = rs.epoch
	}
	w.update([]byte("hello"))
	w.send(encSeeded(1))
	for _, r := range []*client{r1, r2} {
		rs := expect[sReset](r)
		if rs.gen != 1 || rs.state != 2 || rs.epoch != epoch {
			t.Fatalf("reset %+v", rs)
		}
		if p := payloads(r.replay()); len(p) != 1 || p[0] != "hello" {
			t.Fatalf("replay %v", p)
		}
	}
}

func TestReadersGoSoloWhenNoWriterRemains(t *testing.T) {
	h := newHarness(t, nil)
	r, _ := h.join("f", "r", false)
	w, _ := h.join("f", "w", true)
	expect[sSeedRequest](w)
	expect[sReset](r)
	w.close()
	rs := expect[sReset](r)
	if rs.state != 0 || rs.gen != 2 || rs.epoch != "" {
		t.Fatalf("reset %+v", rs)
	}
}

func TestLiveRoomStaysLiveWhenWritersLeave(t *testing.T) {
	h := newHarness(t, nil)
	w, _ := h.seedRoom("f", "w", "x")
	r, _, entries := h.joinLive("f", "r", false)
	if len(entries) != 1 {
		t.Fatalf("entries %v", entries)
	}
	w.close()
	eventually(t, "leave", func() bool { return h.info("f").Writers == 0 })
	if in := h.info("f"); in.State != "live" || in.SyncerUserID != "" {
		t.Fatalf("info %+v", in)
	}
	r.quiet(50 * time.Millisecond)
}
