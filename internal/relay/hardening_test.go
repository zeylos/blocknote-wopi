package relay

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func (h *harness) withConn(file, user string, f func(c *conn)) {
	h.t.Helper()
	rm := h.rl.findRoom(file)
	if rm == nil {
		h.t.Fatalf("no room %q", file)
	}
	rm.mu.Lock()
	defer rm.mu.Unlock()
	for c := range rm.conns {
		if c.claims.UserID == user {
			f(c)
			return
		}
	}
	h.t.Fatalf("no connection of %q", user)
}

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (f *fakeClock) now() time.Time {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.t
}

func (f *fakeClock) advance(d time.Duration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.t = f.t.Add(d)
}

func withClock(f *fakeClock) Option { return func(r *Relay) { r.now = f.now } }

func TestNewRefusesEmptyEditors(t *testing.T) {
	defer func() {
		msg, _ := recover().(string)
		if !strings.Contains(msg, "Editors") {
			t.Fatalf("panic %q", msg)
		}
	}()
	New(DefaultConfig(), tokenVerifier{})
	t.Fatal("New accepted an empty editor list")
}

func TestEditorListGate(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.Editors = map[string]uint64{"ed": 3} })
	a, _ := h.seedRoom("f", "a", "s")
	a.role()
	r, _, _ := h.joinLive("f", "r", false)

	// A client cannot raise the schema above the maximum of the list.
	evil := h.connectOpts(joinOpts{token: tok("f", "evil", true), schema: 1 << 50}, "evil")
	evil.wantClose(statusTooOld)
	zero := h.dialRaw()
	zero.send(encJoin(joinOpts{version: protocolVersion, token: tok("f", "zero", true), editor: "ed", schema: 0}))
	zero.start().wantClose(statusTooOld)
	over := h.connectOpts(joinOpts{token: tok("f", "over", false), schema: 4}, "over")
	over.wantClose(statusTooOld)

	// A client cannot add an editor.
	other := h.connectOpts(joinOpts{token: tok("f", "other", true), editor: "evil"}, "other")
	other.wantClose(statusEditor)
	fresh := h.connectOpts(joinOpts{token: tok("g", "other", true), editor: "evil"}, "other")
	fresh.wantClose(statusEditor)

	// The honest clients stay connected and the room keeps its schema.
	r.send(encPing(1))
	expect[sPong](r)
	if in := h.info("f"); in.Schema != 1 || in.Editor != "ed" || in.Conns != 2 {
		t.Fatalf("info %+v", in)
	}
	up := h.connectOpts(joinOpts{token: tok("f", "up", true), schema: 3}, "up")
	expect[sWelcome](up)
	r.wantClose(statusTooOld)
	a.wantClose(statusTooOld)
}

func TestAwarenessFrameLimits(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxClientIDs = 2; c.MaxAwarenessBytes = 256 })
	a, _ := h.seedRoom("f", "a", "s")
	a.role()
	b, _, _ := h.joinLive("f", "b", false)
	c, _, _ := h.joinLive("f", "c", false)

	three := awarenessData(
		awarenessEntry{id: 1, clock: 1, state: []byte("{}")},
		awarenessEntry{id: 2, clock: 1, state: []byte("{}")},
		awarenessEntry{id: 3, clock: 1, state: []byte("{}")},
	)
	b.send(encAwarenessFrame(three))
	b.wantClose(statusProtocol)

	big := awarenessData(awarenessEntry{id: 1, clock: 1, state: []byte(`{"x":"` + strings.Repeat("a", 2*2*256) + `"}`)})
	c.send(encAwarenessFrame(big))
	c.wantClose(statusProtocol)

	// The honest writer stays connected.
	a.send(encPing(1))
	expect[sPong](a)
}

func TestDecodeAwarenessChecksTheCountBeforeAllocation(t *testing.T) {
	tests := []struct {
		name       string
		count      uint64
		maxEntries int
	}{
		{"count above the limit", 1 << 40, 4},
		{"count above the bytes of the frame", 1 << 20, 1 << 21},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			huge := appendUint(nil, tt.count)
			huge = append(huge, make([]byte, 1<<20)...)
			var err error
			allocs := testing.AllocsPerRun(10, func() { _, err = decodeAwareness(huge, tt.maxEntries) })
			if err == nil {
				t.Fatal("no error for a huge count")
			}
			if allocs > 0 {
				t.Fatalf("%v allocations for a refused frame", allocs)
			}
		})
	}
}

func TestPreJoinFrameLimit(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxJoinBytes = 1 << 10 })
	c := h.dialRaw()
	big := make([]byte, 2<<10)
	big[0] = typeJoin
	c.sendQuiet(big)
	if code := c.waitClose(); code != statusTooBig {
		t.Fatalf("close code %d, want %d", code, statusTooBig)
	}

	// After WELCOME the limit is MaxFrameBytes.
	w, _ := h.seedRoom("f", "w")
	w.update(bytes.Repeat([]byte("a"), 8<<10))
	w.ackAllLenient(1)
}

func TestMaxConns(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxConns = 2 })
	c1 := h.dialRaw()
	h.dialRaw()
	dial := func() (*http.Response, error) {
		ctx, cancel := context.WithTimeout(context.Background(), wait)
		defer cancel()
		ws, resp, err := websocket.Dial(ctx, "ws://relay/ws", &websocket.DialOptions{HTTPClient: h.http})
		if err == nil {
			_ = ws.CloseNow()
			return nil, nil
		}
		return resp, err
	}
	resp, err := dial()
	if err == nil || resp == nil || resp.StatusCode != 503 {
		t.Fatalf("third connection: %v %v", resp, err)
	}
	c1.close()
	eventually(t, "a free slot", func() bool {
		_, err := dial()
		return err == nil
	})
}

// A failed upgrade must release its slot: with MaxConns 1, three plain HTTP
// requests to the endpoint must not use up the only slot.
func TestMaxConnsSlotIsFreeAfterFailedUpgrades(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxConns = 1 })
	for i := 0; i < 3; i++ {
		resp, err := h.http.Get("http://relay/ws")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode == http.StatusServiceUnavailable {
			t.Fatalf("request %d: status 503, the slot of a failed upgrade stayed in use", i)
		}
	}
	hdr := http.Header{"Origin": {"https://evil.example"}}
	_, resp, err := websocket.Dial(t.Context(), "ws://relay/ws", &websocket.DialOptions{HTTPClient: h.http, HTTPHeader: hdr})
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross origin upgrade: %v %v", resp, err)
	}
	h.seedRoom("f", "a")
}

func TestEmptyUpdateClosesTheConnection(t *testing.T) {
	h := newHarness(t, nil)
	w, _ := h.seedRoom("f", "w", "s")
	w.role()
	w.update(nil)
	w.wantClose(statusProtocol)
	if in := h.info("f"); in.Head != 1 {
		t.Fatalf("head %d", in.Head)
	}
}

func TestMaxEntries(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxEntries = 5 })
	w, _ := h.seedRoom("f", "w")
	for i := 0; i < 5; i++ {
		w.update([]byte("x"))
	}
	w.ackAllLenient(5)
	w.update([]byte("x"))
	w.wantClose(statusTooBig)
	if in := h.info("f"); in.Head != 5 || in.Entries != 5 {
		t.Fatalf("info %+v", in)
	}
}

func TestEntryOverheadCountsInTheRoomSize(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxRoomBytes = 3*(1+entryOverhead) - 1; c.CompactBytes = 1 << 30 })
	w, _ := h.seedRoom("f", "w")
	w.update([]byte("x"))
	w.update([]byte("x"))
	w.ackAllLenient(2)
	w.update([]byte("x"))
	w.wantClose(statusTooBig)
	if in := h.info("f"); in.Bytes != 2*(1+entryOverhead) {
		t.Fatalf("bytes %d", in.Bytes)
	}
}

func TestSmallUpdatesDoNotKeepReadBuffers(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.CompactEntries = 1 << 30 })
	a, _ := h.seedRoom("f", "a")
	runtime.GC()
	var m0, m1 runtime.MemStats
	runtime.ReadMemStats(&m0)
	const n = 20000
	for i := 0; i < n; i++ {
		a.update([]byte{1})
	}
	eventually(t, "entries", func() bool { return h.info("f").Head == n })
	runtime.GC()
	runtime.ReadMemStats(&m1)
	per := float64(int64(m1.HeapAlloc)-int64(m0.HeapAlloc)) / n
	// A retained read buffer costs at least 512 bytes for each entry.
	if per > 256 {
		t.Fatalf("heap growth %.0f bytes for each entry", per)
	}
}

func TestClientIDReservation(t *testing.T) {
	clk := &fakeClock{t: time.Now()}
	h := newHarness(t, nil, withClock(clk))
	a, _ := h.seedRoom("f", "a")
	a.role()
	b, _, _ := h.joinLive("f", "b", true)
	evil, _, _ := h.joinLive("f", "evil", false)
	b.sendAwareness(awarenessEntry{id: 500, clock: 3, state: []byte(`{"n":"b"}`)})
	a.awareness()
	evil.awareness()
	b.close()
	a.awareness()
	evil.awareness()

	// Another user cannot take the id. The second entry proves that the frame arrived.
	evil.sendAwareness(
		awarenessEntry{id: 500, clock: 4, state: []byte(`{"n":"squat"}`)},
		awarenessEntry{id: 501, clock: 1, state: []byte(`{}`)},
	)
	if es := a.awareness(); len(es) != 1 || es[0].id != 501 {
		t.Fatalf("entries %+v", es)
	}

	// The same user takes the id again from a new connection.
	b2, _, _ := h.joinLive("f", "b", true)
	b2.awareness()
	b2.sendAwareness(awarenessEntry{id: 500, clock: 5, state: []byte(`{"n":"b again"}`)})
	if es := a.awareness(); len(es) != 1 || es[0].id != 500 || es[0].clock != 5 {
		t.Fatalf("entries %+v", es)
	}

	// After ClientIDReserve another user can take a free id.
	b2.close()
	a.awareness()
	clk.advance(DefaultConfig().ClientIDReserve + time.Second)
	evil.sendAwareness(
		awarenessEntry{id: 500, clock: 9, state: []byte(`{"n":"free"}`)},
		awarenessEntry{id: 502, clock: 1, state: []byte(`{}`)},
	)
	if es := a.awareness(); len(es) != 2 || es[0].id != 500 || es[1].id != 502 {
		t.Fatalf("entries %+v", es)
	}
}

func TestClientIDReservationsOfOneUserAreBounded(t *testing.T) {
	h := newHarness(t, nil)
	rm := newRoom(h.rl, "x")
	now := time.Now()
	for i := uint64(0); i < 3*maxReservationsPerUser; i++ {
		rm.reserve(i, "u", now)
	}
	if len(rm.reserved) != maxReservationsPerUser {
		t.Fatalf("%d reservations, want %d", len(rm.reserved), maxReservationsPerUser)
	}
	if _, ok := rm.reserved[0]; ok {
		t.Fatal("the oldest reservation stayed")
	}
	if _, ok := rm.reserved[3*maxReservationsPerUser-1]; !ok {
		t.Fatal("the newest reservation is gone")
	}
}

func TestClientIDReservationsOfARoomAreBounded(t *testing.T) {
	h := newHarness(t, nil)
	rm := newRoom(h.rl, "x")
	now := time.Now()
	for i := uint64(0); i < maxReservations; i++ {
		rm.reserve(i, fmt.Sprint("user", i), now)
	}
	rm.reserve(maxReservations, "newcomer", now)
	if len(rm.reserved) != maxReservations {
		t.Fatalf("%d reservations, want %d", len(rm.reserved), maxReservations)
	}
	if _, ok := rm.reserved[maxReservations]; ok {
		t.Fatal("a new user took a slot of a full room")
	}
	if _, ok := rm.reserved[0]; !ok {
		t.Fatal("a reservation of another user was evicted")
	}
	// A reservation that expired frees its slot.
	rm.reserve(maxReservations, "newcomer", now.Add(DefaultConfig().ClientIDReserve+time.Second))
	if _, ok := rm.reserved[maxReservations]; !ok {
		t.Fatal("no reservation after the old ones expired")
	}
}

// A user cannot evict the reservation of another user with many reconnects.
func TestReservationIsNotEvictedByAnotherUser(t *testing.T) {
	h, a, b := awRoom(t, nil)
	b.sendAwareness(awarenessEntry{id: 500, clock: 3, state: []byte(`{"n":"b"}`)})
	a.awareness()
	b.close()
	a.awareness()
	id := uint64(10000)
	for i := 0; i < maxReservations/4+1; i++ {
		e, _, _ := h.joinLive("f", "evil", false)
		var es []awarenessEntry
		for k := 0; k < 4; k++ {
			id++
			es = append(es, awarenessEntry{id: id, clock: 1, state: []byte(`{}`)})
		}
		e.sendAwareness(es...)
		e.send(encPing(1))
		expect[sPong](e)
		e.close()
		eventually(t, "leave", func() bool { return h.info("f").Conns == 1 })
	}
	rm := h.rl.findRoom("f")
	rm.mu.Lock()
	_, still := rm.reserved[500]
	rm.mu.Unlock()
	if !still {
		t.Fatalf("the reservation of id 500 of user b was evicted by %d reconnects of another user", maxReservations/4+1)
	}
}

func TestAwarenessClockLimit(t *testing.T) {
	_, a, b := awRoom(t, nil)
	a.sendAwareness(
		awarenessEntry{id: 1, clock: maxUint, state: []byte(`{}`)},
		awarenessEntry{id: 2, clock: maxUint - 1, state: []byte(`{}`)},
	)
	if es := b.awareness(); len(es) != 1 || es[0].id != 2 {
		t.Fatalf("entries %+v", es)
	}
	a.close()
	es := b.awareness()
	if len(es) != 1 || es[0].id != 2 || es[0].clock != maxUint {
		t.Fatalf("removal %+v", es)
	}
}

func TestNoAwarenessInSoloAndWaitingStates(t *testing.T) {
	h := newHarness(t, nil)
	r1, _ := h.join("f", "r1", false)
	r2, _ := h.join("f", "r2", false)
	r1.sendAwareness(awarenessEntry{id: 1, clock: 1, state: []byte(`{}`)})
	r1.send(encPing(1))
	expect[sPong](r1)
	r2.send(encPing(2))
	for {
		switch f := r2.next().(type) {
		case sAwareness:
			t.Fatalf("awareness in the solo state: %+v", f.entries)
		case sPong:
			goto solo
		}
	}
solo:
	// A writer joins and the room waits for its seed. The writer sends awareness.
	w, _ := h.join("f", "w", true)
	expect[sSeedRequest](w)
	w.sendAwareness(awarenessEntry{id: 2, clock: 1, state: []byte(`{}`)})
	w.send(encPing(3))
	expect[sPong](w)
	r2.send(encPing(4))
	for {
		switch f := r2.next().(type) {
		case sAwareness:
			t.Fatalf("awareness in the waiting state: %+v", f.entries)
		case sReset:
		case sPong:
			goto waiting
		}
	}
waiting:
	// The states of both come with the live state.
	w.send(encSeeded(w.gen))
	w.replay()
	w.role()
	if es := w.awareness(); len(es) != 1 || es[0].id != 1 {
		t.Fatalf("entries of w %+v", es)
	}
	expect[sReset](r2)
	if es := r2.awareness(); len(es) != 2 || es[0].id != 1 || es[1].id != 2 {
		t.Fatalf("entries of r2 %+v", es)
	}
}

func TestUpdateOfNonSeederWriterDuringSeedCountsViolations(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxViolations = 3 })
	a, _ := h.join("f", "a", true)
	expect[sSeedRequest](a)
	b, _ := h.join("f", "b", true)
	for i := 0; i < 3; i++ {
		b.update([]byte("intruder"))
	}
	b.wantClose(statusForbidden)
	if in := h.info("f"); in.Head != 0 {
		t.Fatalf("head %d", in.Head)
	}
}

func TestStaleSnapshotTimerIsIgnored(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.CompactEntries = 5 })
	a, _ := h.seedRoom("f", "a")
	a.role()
	b, _, _ := h.joinLive("f", "b", true)
	for i := 0; i < 6; i++ {
		b.update([]byte(fmt.Sprint("e", i)))
	}
	a.snapshotRequest()
	rm := h.rl.findRoom("f")
	rm.mu.Lock()
	oldID := rm.snap.id
	rm.mu.Unlock()
	_ = a.ws.CloseNow()
	if r := b.role(); !r.syncer {
		t.Fatal("b is not the syncer")
	}
	b.snapshotRequest()
	// A callback of the first timer can wait for the lock while the new request opens.
	rm.snapshotTimedOut(oldID)
	if in := h.info("f"); in.SyncerUserID != "b" || !in.Snapshotting {
		t.Fatalf("the stale timer changed the room: %+v", in)
	}
}

func TestStaleSeedTimerIsIgnored(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.join("f", "a", true)
	expect[sSeedRequest](a)
	rm := h.rl.findRoom("f")
	rm.mu.Lock()
	oldIdle, deadline := rm.seed.idleSeq, rm.seed.deadlineSeq
	rm.mu.Unlock()
	a.update([]byte("p"))
	a.ackAll(1)
	rm.seedTimedOut(oldIdle, 0, "stale idle timer")
	rm.seedTimedOut(0, deadline+1, "stale deadline timer")
	a.send(encPing(1))
	expect[sPong](a)
	if in := h.info("f"); in.State != "waiting" || in.SeederUserID != "a" {
		t.Fatalf("a stale timer changed the room: %+v", in)
	}
}

func TestSeedTimeoutRestartsAtEachUpdate(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SeedTimeout = 400 * time.Millisecond })
	a, _ := h.join("f", "a", true)
	expect[sSeedRequest](a)
	start := time.Now()
	for i := 0; time.Since(start) < 900*time.Millisecond; i++ {
		a.update([]byte("p"))
		time.Sleep(100 * time.Millisecond)
	}
	a.send(encSeeded(a.gen))
	a.replay()
	if in := h.info("f"); in.State != "live" {
		t.Fatalf("info %+v", in)
	}
}

func TestSeedDeadlineBoundsTheSeed(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.SeedTimeout = 10 * time.Second; c.SeedDeadline = 300 * time.Millisecond })
	a, _ := h.join("f", "a", true)
	expect[sSeedRequest](a)
	b, _ := h.join("f", "b", true)
	stop := make(chan struct{})
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
				a.seq++
				a.sendQuiet(encUpdate(a.gen, a.seq, []byte("p")))
			}
		}
	}()
	defer close(stop)
	a.wantClose(statusTimeout)
	if r := expect[sReset](b); r.gen != 2 || r.state != 1 {
		t.Fatalf("reset %+v", r)
	}
	expect[sSeedRequest](b)
}

func TestReseedDuringSeed(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.join("f", "a", true)
	expect[sSeedRequest](a)
	b, _ := h.join("f", "b", true)
	a.update([]byte("partial"))
	a.ackAll(1)

	ran := false
	h.rl.ReseedWith("f", func() { ran = true })
	if !ran {
		t.Fatal("ReseedWith did not run fn")
	}
	// The seeder gets a new SEED_REQUEST. The partial log is gone.
	if r := a.reset(); r.gen != 2 || r.state != 1 {
		t.Fatalf("reset %+v", r)
	}
	if sr := expect[sSeedRequest](a); sr.gen != 2 {
		t.Fatalf("seed request %+v", sr)
	}
	if r := b.reset(); r.gen != 2 || r.state != 1 {
		t.Fatalf("reset of b %+v", r)
	}
	if in := h.info("f"); in.State != "waiting" || in.Head != 0 || in.SeederUserID != "a" {
		t.Fatalf("info %+v", in)
	}

	// An update and a SEEDED of the old gen change nothing.
	a.seq++
	a.send(encUpdate(1, a.seq, []byte("stale")))
	a.send(encSeeded(1))
	a.gen = 2
	a.update([]byte("new"))
	a.send(encSeeded(2))
	a.replay()
	if r := b.reset(); r.gen != 2 || r.state != 2 {
		t.Fatalf("reset of b %+v", r)
	}
	if p := payloads(b.replay()); fmt.Sprint(p) != "[new]" {
		t.Fatalf("replay %v", p)
	}
}

func TestReseedDuringReplay(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.CompactBytes = 1 << 30; c.CompactEntries = 1 << 20 })
	a, _ := h.seedRoom("f", "a")
	a.role()
	payload := bytes.Repeat([]byte("p"), 64<<10)
	const n = 64
	for i := 0; i < n; i++ {
		a.update(payload)
	}
	a.ackAllLenient(n)

	// The writer b joins and does not read, so its replay stays open.
	b := h.dialRaw()
	b.user = "b"
	b.send(encJoin(joinOpts{version: protocolVersion, token: tok("f", "b", true), editor: "ed", schema: 1}))
	eventually(t, "join of b", func() bool { return h.info("f").Conns == 2 })

	h.rl.Reseed("f")
	if r := a.reset(); r.gen != 2 || r.state != 1 {
		t.Fatalf("reset %+v", r)
	}
	expect[sSeedRequest](a)
	a.gen = 2
	a.update([]byte("new"))
	a.send(encSeeded(2))
	a.replay()

	b.start()
	expect[sWelcome](b)
	// The old replay ends with RESET. It never ends with the old SYNCED.
	for {
		switch f := b.next().(type) {
		case sSynced:
			t.Fatal("SYNCED of the old replay")
		case sReset:
			if f.gen == 2 && f.state == 2 {
				if p := payloads(b.replay()); fmt.Sprint(p) != "[new]" {
					t.Fatalf("replay %v", p)
				}
				return
			}
		}
	}
}

func TestIfEpochAndReseedWithAreAtomic(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "s")
	a.role()
	if h.rl.IfEpoch("f", strings.Repeat("0", 32), func() { t.Error("fn ran for another epoch") }) {
		t.Fatal("IfEpoch accepted another epoch")
	}
	if h.rl.IfEpoch("f", "", func() { t.Error("fn ran for an empty epoch") }) {
		t.Fatal("IfEpoch accepted an empty epoch")
	}
	if h.rl.IfEpoch("missing", w.epoch, func() { t.Error("fn ran for a missing room") }) {
		t.Fatal("IfEpoch accepted a missing room")
	}

	var reseeded atomic.Bool
	var late atomic.Int32
	var ran atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 200; j++ {
				h.rl.IfEpoch("f", w.epoch, func() {
					ran.Add(1)
					if reseeded.Load() {
						late.Add(1)
					}
				})
			}
		}()
	}
	if !h.rl.ReseedWith("f", func() { reseeded.Store(true) }) {
		t.Fatal("ReseedWith did not run for a live room")
	}
	wg.Wait()
	if late.Load() != 0 {
		t.Fatalf("%d calls of fn ran for the old epoch after the reseed", late.Load())
	}
	// The room waits for its seed, so no epoch is live.
	if h.rl.IfEpoch("f", h.info("f").Epoch, func() { t.Error("fn ran while the room waits") }) {
		t.Fatal("IfEpoch accepted a room in a seed")
	}
}

// A live room always has an epoch. The empty-epoch check is a second guard, so
// the test gives a live room an empty epoch to reach it.
func TestIfEpochRefusesAnEmptyEpochOfALiveRoom(t *testing.T) {
	h := newHarness(t, nil)
	h.seedRoom("f", "a", "s")
	rm := h.rl.findRoom("f")
	rm.mu.Lock()
	rm.epoch = ""
	rm.mu.Unlock()
	if h.rl.IfEpoch("f", "", func() { t.Error("fn ran for an empty epoch") }) {
		t.Fatal("IfEpoch accepted an empty epoch")
	}
}

func TestIfEpochAcceptsTheLiveEpoch(t *testing.T) {
	h := newHarness(t, nil)
	_, w := h.seedRoom("f", "a", "s")
	ran := false
	if !h.rl.IfEpoch("f", w.epoch, func() { ran = true }) || !ran {
		t.Fatal("IfEpoch refused the live epoch")
	}
}

// The gen counts from 1 in each instance, but the epoch is unique. A push of
// the old history of an expired room instance must not pass.
func TestIfEpochRefusesTheEpochOfAnotherInstance(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.EmptyRoomTTL = 50 * time.Millisecond })
	a, w := h.seedRoom("f", "a", "s")
	oldInstance := h.info("f").Instance
	a.close()
	eventually(t, "room expired", func() bool { _, ok := h.rl.RoomInfo("f"); return !ok })
	_, w2 := h.seedRoom("f", "b", "s")
	in := h.info("f")
	if in.Instance == oldInstance || in.Gen != w.gen {
		t.Fatalf("the test needs a new instance with the same gen: %+v, old instance %s, old gen %d", in, oldInstance, w.gen)
	}
	if h.rl.IfEpoch("f", w.epoch, func() { t.Error("fn ran for the epoch of another instance") }) {
		t.Fatal("IfEpoch accepts the epoch of another instance")
	}
	if !h.rl.IfEpoch("f", w2.epoch, func() {}) {
		t.Fatal("IfEpoch refuses the epoch of the live instance")
	}
}

func TestReseedWithDoesNotRunForARoomWithoutHistory(t *testing.T) {
	h := newHarness(t, nil)
	if h.rl.ReseedWith("missing", func() { t.Error("fn ran for a missing room") }) {
		t.Fatal("ReseedWith ran for a missing room")
	}
	r, w := h.join("f", "r", false)
	if w.state != 0 {
		t.Fatalf("state %d, want solo", w.state)
	}
	if h.rl.ReseedWith("f", func() { t.Error("fn ran for a solo room") }) {
		t.Fatal("ReseedWith ran for a solo room")
	}
	r.send(encPing(1))
	expect[sPong](r)
}

func TestPingAndEventDuringLongReplay(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.CompactBytes = 1 << 30; c.CompactEntries = 1 << 20 })
	w, _ := h.seedRoom("f", "w")
	w.role()
	payload := bytes.Repeat([]byte("p"), 64<<10)
	const n = 128
	for i := 0; i < n; i++ {
		w.update(payload)
	}
	w.ackAllLenient(n)

	slow := h.dialRaw()
	slow.user = "slow"
	slow.send(encJoin(joinOpts{version: protocolVersion, token: tok("f", "slow", false), editor: "ed", schema: 1}))
	const pings = 100
	for i := 0; i < pings; i++ {
		slow.send(encPing(uint64(i)))
	}
	slow.send(encClientError(1, 0, "marker"))
	// The marker proves that the server handled all pings. The client has read nothing.
	eventually(t, "pings handled", func() bool { return h.info("f").ClientErrors == 1 })
	h.rl.BroadcastToRoom("f", "note", []byte(`{}`))

	slow.start()
	expect[sWelcome](slow)
	var lastPong uint64
	sawPong, sawEvent := false, false
	for {
		switch f := slow.next().(type) {
		case sPong:
			sawPong, lastPong = true, f.nonce
		case sEvent:
			sawEvent = true
		case sSynced:
			if !sawPong || lastPong != pings-1 || !sawEvent {
				t.Fatalf("SYNCED came before the last PONG (%v, %d) or the EVENT (%v)", sawPong, lastPong, sawEvent)
			}
			return
		}
	}
}

func TestClientErrorLogsOncePerConnection(t *testing.T) {
	var buf syncBuffer
	h := newHarness(t, nil, WithLogger(debugLogger(&buf)))
	c, _ := h.join("f", "r", false)
	const n = 50
	for i := 0; i < n; i++ {
		c.send(encClientError(1, uint64(i), "bad"))
	}
	eventually(t, "count", func() bool { return h.info("f").ClientErrors == n })
	if got := strings.Count(buf.String(), "client reported an update error"); got != 1 {
		t.Fatalf("%d log lines for %d frames", got, n)
	}
	c.close()
	eventually(t, "summary", func() bool {
		return strings.Contains(buf.String(), "client reported update errors") && strings.Contains(buf.String(), fmt.Sprintf("count=%d", n))
	})
}

func TestSyncedNextIsNotBelowStateK(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.CompactEntries = 1000
		c.CompactBytes = 64 << 20
	})
	a, _ := h.seedRoom("f", "a")
	a.role()
	payload := bytes.Repeat([]byte("x"), 4096)
	for i := 0; i < 900; i++ {
		a.update(payload)
	}
	a.ackAll(900)
	// The reader joins and does not read, so its replay stays open at the head of the join.
	slow := h.dialRaw()
	slow.user = "slow"
	slow.send(encJoin(joinOpts{version: protocolVersion, token: tok("f", "slow", false), editor: "ed", schema: 1}))
	eventually(t, "join", func() bool { return h.info("f").Conns == 2 })
	for i := 0; i < 200; i++ {
		a.update(payload)
	}
	req := a.snapshotRequest()
	a.send(encSnapshot(req.gen, req.k, []byte("BASE")))
	eventually(t, "compaction", func() bool { return h.info("f").Floor == req.k })

	slow.start()
	expect[sWelcome](slow)
	var stateK uint64
	for {
		switch f := slow.next().(type) {
		case sState:
			stateK = f.k
		case sSynced:
			if stateK == 0 {
				t.Fatal("the replay had no STATE; the test does not cover the case")
			}
			if f.next < stateK {
				t.Fatalf("SYNCED.next %d is below STATE.k %d", f.next, stateK)
			}
			return
		}
	}
}

func TestNoAwarenessAfterTheRoomLeavesTheLiveState(t *testing.T) {
	h, a, _ := awRoom(t, nil)
	r, _, _ := h.joinLive("f", "r", false)
	a.sendAwareness(awarenessEntry{id: 1, clock: 1, state: []byte(`{}`)})
	r.awareness()

	h.rl.Reseed("f")
	r.reset()
	a.reset()
	expect[sSeedRequest](a)
	a.sendAwareness(awarenessEntry{id: 2, clock: 1, state: []byte(`{}`)})
	a.send(encPing(1))
	expect[sPong](a)
	r.send(encPing(2))
	for {
		switch f := r.next().(type) {
		case sAwareness:
			t.Fatalf("awareness in the waiting state: %+v", f.entries)
		case sPong:
			return
		}
	}
}
