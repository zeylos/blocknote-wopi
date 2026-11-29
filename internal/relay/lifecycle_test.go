package relay

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestReseed(t *testing.T) {
	h := newHarness(t, nil)
	a, w0 := h.seedRoom("f", "a", "old")
	a.role()
	b, _, _ := h.joinLive("f", "b", true)

	h.rl.Reseed("f")
	ra := a.reset()
	rb := b.reset()
	if ra.gen != 2 || ra.state != 1 || ra.epoch == w0.epoch || rb != ra {
		t.Fatalf("resets %+v %+v", ra, rb)
	}
	sr := expect[sSeedRequest](a)
	if sr.gen != 2 {
		t.Fatalf("seed request %+v", sr)
	}
	if in := h.info("f"); in.State != "waiting" || in.Head != 0 || in.SeederUserID != "a" {
		t.Fatalf("info %+v", in)
	}

	// An update of the old gen is dropped. The new seed works.
	b.send(encUpdate(1, b.seq+1, []byte("stale")))
	b.seq++
	a.seq++
	a.send(encUpdate(1, a.seq, []byte("stale")))
	a.gen = 2
	a.update([]byte("new"))
	a.send(encSeeded(2))
	a.replay()
	if r := expect[sReset](b); r.gen != 2 || r.state != 2 {
		t.Fatalf("reset %+v", r)
	}
	if p := payloads(b.replay()); fmt.Sprint(p) != "[new]" {
		t.Fatalf("replay %v", p)
	}
}

func TestReseedIgnoresOtherStates(t *testing.T) {
	h := newHarness(t, nil)
	h.rl.Reseed("missing")
	r, _ := h.join("f", "r", false)
	h.rl.Reseed("f")
	r.send(encPing(1))
	expect[sPong](r)
	if in := h.info("f"); in.Gen != 0 {
		t.Fatalf("gen %d", in.Gen)
	}
}

func TestDropRoom(t *testing.T) {
	h := newHarness(t, nil)
	if h.rl.DropRoom("none") {
		t.Fatal("dropped a missing room")
	}
	a, w0 := h.seedRoom("f", "a", "x")
	if h.rl.DropRoom("f") {
		t.Fatal("dropped a room with a connection")
	}
	a.close()
	eventually(t, "leave", func() bool { return h.info("f").Conns == 0 })
	if !h.rl.DropRoom("f") {
		t.Fatal("empty room not dropped")
	}
	if _, ok := h.rl.RoomInfo("f"); ok {
		t.Fatal("room still exists")
	}
	_, w1 := h.join("f", "b", true)
	if w1.instance == w0.instance || w1.epoch == w0.epoch || w1.state != 1 {
		t.Fatalf("welcome %+v", w1)
	}
}

func TestEmptyRoomKeepsEpochInsideTTL(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.EmptyRoomTTL = time.Hour })
	a, w0 := h.seedRoom("f", "a", "x", "y")
	a.close()
	eventually(t, "leave", func() bool { return h.info("f").Conns == 0 })

	c := h.connectOpts(joinOpts{token: tok("f", "a", true), epoch: w0.epoch, instance: w0.instance, next: 2}, "a")
	w := expect[sWelcome](c)
	if w.epoch != w0.epoch || w.instance != w0.instance || w.gen != w0.gen || w.state != 2 || !w.resume {
		t.Fatalf("welcome %+v", w)
	}
	if es := c.replay(); len(es) != 0 {
		t.Fatalf("entries %v", payloads(es))
	}
}

func TestEmptyRoomExpiresAfterTTL(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.EmptyRoomTTL = 100 * time.Millisecond })
	a, w0 := h.seedRoom("f", "a", "x")
	a.close()
	eventually(t, "room removed", func() bool { _, ok := h.rl.RoomInfo("f"); return !ok })
	c := h.connectOpts(joinOpts{token: tok("f", "a", true), epoch: w0.epoch, instance: w0.instance, next: 1}, "a")
	w := expect[sWelcome](c)
	if w.epoch == w0.epoch || w.instance == w0.instance || w.state != 1 || w.resume || w.gen != 1 {
		t.Fatalf("welcome %+v", w)
	}
	if sr := expect[sSeedRequest](c); sr.gen != 1 {
		t.Fatalf("seed request %+v", sr)
	}
}

func TestEmptyRoomTimerCancelledByJoin(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.EmptyRoomTTL = 150 * time.Millisecond })
	a, _ := h.seedRoom("f", "a")
	a.close()
	eventually(t, "leave", func() bool { return h.info("f").Conns == 0 })
	b, _, _ := h.joinLive("f", "b", true)
	time.Sleep(300 * time.Millisecond)
	if _, ok := h.rl.RoomInfo("f"); !ok {
		t.Fatal("room with a connection expired")
	}
	b.send(encPing(1))
	expectPong(b)
}

func TestBroadcastToRoom(t *testing.T) {
	h := newHarness(t, nil)
	w, _ := h.seedRoom("f", "w")
	w.role()
	r, _, _ := h.joinLive("f", "r", false)
	other, _ := h.join("g", "o", false)

	h.rl.BroadcastToRoom("f", "file-changed", []byte(`{"version":"7"}`))
	h.rl.BroadcastToRoom("missing", "x", nil)
	for _, c := range []*client{w, r} {
		for {
			if e, ok := c.next().(sEvent); ok {
				if e.name != "file-changed" || e.payload != `{"version":"7"}` {
					t.Fatalf("event %+v", e)
				}
				break
			}
		}
	}
	other.quiet(30 * time.Millisecond)
}

func TestCloseRoom(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.seedRoom("f", "a")
	b, _, _ := h.joinLive("f", "b", false)
	other, _ := h.join("g", "o", false)
	h.rl.CloseRoom("f", 4421)
	a.wantClose(4421)
	b.wantClose(4421)
	h.rl.CloseRoom("missing", 4410)
	other.send(encPing(1))
	expect[sPong](other)
	eventually(t, "empty", func() bool { return h.info("f").Conns == 0 })
}

func TestCloseStopsEverything(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SeedTimeout = 50 * time.Millisecond; c.EmptyRoomTTL = 50 * time.Millisecond })
	a, _ := h.seedRoom("f", "a")
	seeding, _ := h.join("s", "w", true)
	expect[sSeedRequest](seeding)
	r, _ := h.join("g", "r", false)
	rooms := []*room{h.rl.findRoom("f"), h.rl.findRoom("s"), h.rl.findRoom("g")}
	h.rl.Close()
	a.wantClose(4410)
	seeding.wantClose(4410)
	r.wantClose(4410)

	// The leave of each connection must not arm a timer in a dead room.
	for _, rm := range rooms {
		rm.mu.Lock()
		dead, empty, idle, deadline := rm.dead, rm.emptyTimer, rm.seed.idle, rm.seed.deadline
		rm.mu.Unlock()
		if !dead || empty != nil || idle != nil || deadline != nil {
			t.Fatalf("room %s after Close: dead %v, timers %v %v %v", rm.id, dead, empty, idle, deadline)
		}
	}
	if _, ok := h.rl.RoomInfo("f"); ok {
		t.Fatal("a room stayed in the map after Close")
	}

	c := h.dialRawMaybe()
	if c != nil {
		t.Fatal("upgrade accepted after Close")
	}
	h.rl.Close()
}

func TestRoomEventsOrder(t *testing.T) {
	ev := &recorder{}
	h := newHarness(t, nil, WithRoomEvents(ev))
	a, _ := h.join("f", "a", true)
	b, _ := h.join("f", "b", false)
	eventually(t, "joins", func() bool { return h.info("f").Conns == 2 })
	a.close()
	eventually(t, "leave a", func() bool { return h.info("f").Conns == 1 })
	b.close()
	eventually(t, "leave b", func() bool { return h.info("f").Conns == 0 })
	want := []string{"join f a w", "join f b r", "leave f a false", "leave f b true"}
	if got := ev.list(); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("events %v, want %v", got, want)
	}
}

func TestRoomEventsConsistentUnderConcurrency(t *testing.T) {
	ev := &recorder{}
	h := newHarness(t, nil, WithRoomEvents(ev))
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := 0; n < 5; n++ {
				c, _ := h.join("f", fmt.Sprintf("u%d", i), i%2 == 0)
				c.close()
			}
		}()
	}
	wg.Wait()
	eventually(t, "all left", func() bool { return h.info("f").Conns == 0 })
	if err := ev.err(); err != "" {
		t.Fatal(err)
	}
	if n := len(ev.list()); n != 200 {
		t.Fatalf("%d events", n)
	}
}

type recorder struct {
	mu      sync.Mutex
	events  []string
	members int
	bad     string
}

func (r *recorder) OnJoin(file, user string, canWrite bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	m := "r"
	if canWrite {
		m = "w"
	}
	r.members++
	r.events = append(r.events, fmt.Sprintf("join %s %s %s", file, user, m))
}

func (r *recorder) OnLeave(file, user string, empty bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.members--
	if r.members < 0 {
		r.bad = "negative member count"
	}
	if empty != (r.members == 0) {
		r.bad = fmt.Sprintf("roomEmpty %v with %d members", empty, r.members)
	}
	r.events = append(r.events, fmt.Sprintf("leave %s %s %v", file, user, empty))
}

func (r *recorder) list() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.events...)
}

func (r *recorder) err() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.bad
}

// reset reads frames until a RESET frame arrives. It skips ROLE frames.
func (c *client) reset() sReset {
	c.t.Helper()
	for {
		switch f := c.next().(type) {
		case sReset:
			return f
		case sRole:
		default:
			c.t.Fatalf("%s: unexpected %T while a RESET was expected", c.user, f)
		}
	}
}
