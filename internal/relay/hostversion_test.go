package relay

import (
	"bytes"
	"encoding/json"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// hostVersionEvent decodes the payload of a host-version event.
func hostVersionEvent(t *testing.T, e sEvent) HostVersion {
	t.Helper()
	if e.name != eventHostVersion {
		t.Fatalf("event %q, want %q", e.name, eventHostVersion)
	}
	var hv HostVersion
	if err := json.Unmarshal([]byte(e.payload), &hv); err != nil {
		t.Fatalf("payload %q: %v", e.payload, err)
	}
	return hv
}

// framesToHostVersion reads frames up to the first host-version event. It returns the frames before it and the event.
func (c *client) framesToHostVersion() (before []any, hv HostVersion) {
	c.t.Helper()
	for {
		f := c.next()
		if e, ok := f.(sEvent); ok && e.name == eventHostVersion {
			return before, hostVersionEvent(c.t, e)
		}
		before = append(before, f)
	}
}

// untilRole reads frames up to the ROLE frame of the seeder.
func (c *client) untilRole() {
	c.t.Helper()
	for {
		if _, ok := c.next().(sRole); ok {
			return
		}
	}
}

func countEntries(frames []any) (n int) {
	for _, f := range frames {
		if _, ok := f.(sEntry); ok {
			n++
		}
	}
	return n
}

func (h *harness) announce(file string, w sWelcome, pos uint64, version string) bool {
	return h.rl.AnnounceHostVersion(file, HostVersion{Version: version, Epoch: w.epoch, Instance: w.instance, CoverPos: pos, Saved: true})
}

// slowReader joins a reader that does not read. Its writer blocks on a full socket when the log grows after the join.
func (h *harness) slowReader(file string) *client {
	h.t.Helper()
	slow := h.dialRaw()
	slow.user = "slow"
	slow.send(encJoin(joinOpts{version: protocolVersion, token: tok(file, "r", false), editor: "ed", schema: 1, counter: h.counters.Add(1)}))
	eventually(h.t, "slow reader joined", func() bool { return h.info(file).Readers == 1 })
	return slow
}

func bigLog(a *client, n int) {
	big := bytes.Repeat([]byte("x"), 1<<20)
	for i := 0; i < n; i++ {
		a.update(big)
	}
	a.ackAll(uint64(n) + 1)
}

func slowConfig(c *Config) {
	c.CompactEntries, c.CompactBytes = 1<<20, 1<<40
	c.WriteTimeout = time.Minute
}

func TestHostVersionComesAfterEveryEntryBelowCoverPos(t *testing.T) {
	h := newHarness(t, slowConfig)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	slow := h.slowReader("f")
	bigLog(a, 8)
	if !h.announce("f", w, 9, "V2") {
		t.Fatal("the room dropped the event")
	}
	slow.start()
	before, hv := slow.framesToHostVersion()
	if got := countEntries(before); got != 9 {
		t.Fatalf("the event came after %d entries, want all 9 below coverPos", got)
	}
	if hv.Version != "V2" || hv.CoverPos != 9 || !hv.Saved || hv.Epoch != w.epoch || hv.Instance != w.instance {
		t.Fatalf("event %+v", hv)
	}
}

func TestHostVersionWaitsForTheGateOfItsOwnCoverPos(t *testing.T) {
	h := newHarness(t, slowConfig)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	slow := h.slowReader("f")
	bigLog(a, 8)
	h.announce("f", w, 3, "V2")
	slow.start()
	before, hv := slow.framesToHostVersion()
	if got := countEntries(before); got < 3 {
		t.Fatalf("the event came after %d entries, want at least 3", got)
	}
	if hv.CoverPos != 3 {
		t.Fatalf("coverPos %d", hv.CoverPos)
	}
}

func TestHostVersionOnlyNewestStaysInTheQueueOfASlowConnection(t *testing.T) {
	h := newHarness(t, slowConfig)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	slow := h.slowReader("f")
	bigLog(a, 8)
	for i, v := range []string{"V2", "V3", "V4"} {
		h.announce("f", w, uint64(4+i), v)
	}
	slow.start()
	before, hv := slow.framesToHostVersion()
	if hv.Version != "V4" {
		t.Fatalf("first event %+v, want V4", hv)
	}
	for seen := countEntries(before); seen < 9; {
		if _, ok := slow.next().(sEntry); ok {
			seen++
		}
	}
	slow.quiet(100 * time.Millisecond)
}

func TestHostVersionReachesAConnectionThatJoinsLaterAfterItsReplay(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed", "one", "two")
	a.role()
	h.announce("f", w, 3, "V2")
	if got, ok := h.rl.LastHostVersion("f"); !ok || got.Version != "V2" || got.CoverPos != 3 {
		t.Fatalf("LastHostVersion = %+v, %v", got, ok)
	}
	c, _ := h.join("f", "b", true)
	before, hv := c.framesToHostVersion()
	if got := countEntries(before); got != 3 {
		t.Fatalf("the event came after %d entries, want 3", got)
	}
	var synced bool
	for _, f := range before {
		_, isSynced := f.(sSynced)
		synced = synced || isSynced
	}
	if !synced || hv.Version != "V2" {
		t.Fatalf("synced %v, event %+v", synced, hv)
	}
}

func TestHostVersionReachesAResumingConnectionAfterItsReplay(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed", "one", "two")
	a.role()
	h.announce("f", w, 3, "V2")
	c := h.connectOpts(joinOpts{token: tok("f", "b", true), epoch: w.epoch, instance: w.instance, next: 1}, "b")
	if got := expect[sWelcome](c); !got.resume {
		t.Fatalf("WELCOME %+v, want a resume", got)
	}
	before, hv := c.framesToHostVersion()
	if got := countEntries(before); got != 2 || hv.CoverPos != 3 {
		t.Fatalf("entries before the event %d, event %+v", got, hv)
	}
}

func TestHostVersionOfAnotherEpochOrInstanceIsDropped(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	other := w
	other.epoch = "0123456789abcdef0123456789abcdef"
	if h.announce("f", other, 1, "V2") {
		t.Fatal("an event of another epoch was accepted")
	}
	other = w
	other.instance = "0000000000000000"
	if h.announce("f", other, 1, "V2") {
		t.Fatal("an event of another instance was accepted")
	}
	if h.rl.AnnounceHostVersion("missing", HostVersion{Epoch: w.epoch}) {
		t.Fatal("an event for a missing room was accepted")
	}
	if _, ok := h.rl.LastHostVersion("f"); ok {
		t.Fatal("the room kept a dropped event")
	}
	a.quiet(100 * time.Millisecond)
}

func TestHostVersionCoverPosAboveTheHeadBecomesTheHead(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	h.announce("f", w, 500, "V2")
	_, hv := a.framesToHostVersion()
	if hv.CoverPos != 1 {
		t.Fatalf("coverPos %d, want the head 1", hv.CoverPos)
	}
}

func TestReseedForgetsTheHostVersion(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	h.announce("f", w, 1, "V2")
	a.framesToHostVersion()
	if !h.rl.ReseedWith("f", nil) {
		t.Fatal("no reseed")
	}
	if _, ok := h.rl.LastHostVersion("f"); ok {
		t.Fatal("the room kept the event after a reseed")
	}
	b, _ := h.join("f", "b", false)
	b.quiet(100 * time.Millisecond)
}

func TestReseedDropsAnEventThatWaitsInTheQueue(t *testing.T) {
	h := newHarness(t, slowConfig)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	slow := h.slowReader("f")
	bigLog(a, 8)
	h.announce("f", w, 9, "V2")
	h.rl.ReseedWith("f", nil)
	for f := a.next(); ; f = a.next() {
		if sr, ok := f.(sSeedRequest); ok {
			a.gen = sr.gen
			break
		}
	}
	// The new log is longer than the coverPos of the old event, so the gate of a kept event would open.
	for range 10 {
		a.update([]byte("new"))
	}
	a.send(encSeeded(a.gen))
	eventually(t, "live again", func() bool { return h.info("f").State == "live" })
	slow.start()
	liveReset := false
	for {
		switch f := slow.next().(type) {
		case sEvent:
			if f.name == eventHostVersion {
				t.Fatal("an event of the old epoch came after the reseed")
			}
		case sReset:
			liveReset = liveReset || f.state == 2
		case sSynced:
			if liveReset {
				return
			}
		}
	}
}

// seedWithBase seeds a room "f" in which the seeder loaded the host file at version.
func (h *harness) seedWithBase(version string, updates ...string) (*client, sWelcome) {
	h.t.Helper()
	c, w := h.join("f", "a", true)
	expect[sSeedRequest](c)
	h.rl.NoteSeedBase("f", w.epoch, version)
	for _, u := range updates {
		c.update([]byte(u))
	}
	c.send(encSeeded(c.gen))
	return c, w
}

func TestFileSeedSendsTheBaseVersionAtTheHead(t *testing.T) {
	h := newHarness(t, nil)
	c, w := h.seedWithBase("V1", "seed 1", "seed 2")
	_, hv := c.framesToHostVersion()
	if hv != (HostVersion{Version: "V1", Epoch: w.epoch, Instance: w.instance, CoverPos: 2, Saved: true}) {
		t.Fatalf("event %+v", hv)
	}
	if got, ok := h.rl.LastHostVersion("f"); !ok || got != hv {
		t.Fatalf("LastHostVersion = %+v, %v", got, ok)
	}
}

func TestFileSeedOfAnEmptyFileSendsTheEventWithPositionZero(t *testing.T) {
	h := newHarness(t, nil)
	c, _ := h.seedWithBase("V1")
	_, hv := c.framesToHostVersion()
	if hv.Version != "V1" || hv.CoverPos != 0 || !hv.Saved {
		t.Fatalf("event %+v", hv)
	}
}

func TestSeedWithNoBaseSendsNoEventUntilTheFirstAnnounce(t *testing.T) {
	h := newHarness(t, nil)
	c, w := h.seedWithBase("", "seed")
	c.untilRole()
	c.quiet(100 * time.Millisecond)
	if _, ok := h.rl.LastHostVersion("f"); ok {
		t.Fatal("the room holds an event after a seed with no base")
	}
	reader, _ := h.join("f", "r", false)
	reader.replay()
	reader.quiet(100 * time.Millisecond)
	if !h.announce("f", w, 1, "V2") {
		t.Fatal("the room dropped the first save event")
	}
	if _, hv := c.framesToHostVersion(); hv.Version != "V2" {
		t.Fatalf("event %+v", hv)
	}
}

func TestSeedBaseOfAnotherEpochIsIgnored(t *testing.T) {
	h := newHarness(t, nil)
	c, w := h.join("f", "a", true)
	expect[sSeedRequest](c)
	h.rl.NoteSeedBase("f", "0123456789abcdef0123456789abcdef", "V1")
	h.rl.NoteSeedBase("missing", w.epoch, "V1")
	c.update([]byte("seed"))
	c.send(encSeeded(c.gen))
	c.untilRole()
	c.quiet(100 * time.Millisecond)
}

func TestNoteSeedBaseWithAnEmptyVersionRemovesTheBase(t *testing.T) {
	h := newHarness(t, nil)
	c, w := h.join("f", "a", true)
	expect[sSeedRequest](c)
	h.rl.NoteSeedBase("f", w.epoch, "V1")
	h.rl.NoteSeedBase("f", w.epoch, "")
	c.update([]byte("seed"))
	c.send(encSeeded(c.gen))
	c.untilRole()
	c.quiet(100 * time.Millisecond)
}

func TestPushCallsTheStoreFunctionWithTheClampedPositionAndTheInstance(t *testing.T) {
	h, a, w := editedRoom(t)
	a.update([]byte("more"))
	a.ackAll(3)
	var gotPos uint64
	var gotInstance string
	got := h.rl.Push("f", Push{Epoch: w.epoch, Pos: 99}, func(pos uint64, instance string) bool {
		gotPos, gotInstance = pos, instance
		return true
	})
	if got != PushStored || gotPos != 3 || gotInstance != w.instance {
		t.Fatalf("result %v, pos %d, instance %q; want stored, 3, %q", got, gotPos, gotInstance, w.instance)
	}
}

func TestExitCandidateStoresWithThePositionOfThePush(t *testing.T) {
	h, a, w := sessionRoom(t)
	var gotPos uint64
	var gotInstance string
	h.rl.Push("f", Push{Epoch: w.epoch, Pos: 1, Session: "s1", N: 4, Exit: true, Later: func(pos uint64, instance string) bool {
		gotPos, gotInstance = pos, instance
		return true
	}}, func(uint64, string) bool { panic("the room has no edit") })
	a.update([]byte("U"))
	a.stored()
	if gotPos != 1 || gotInstance != w.instance {
		t.Fatalf("pos %d, instance %q; want the position of the push, 1, and %q", gotPos, gotInstance, w.instance)
	}
}

func TestQueuedCloseDeliversTheQueuedEventBeforeTheClose(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		slowConfig(c)
		c.CloseGrace = 20 * time.Second
	})
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	slow := h.slowReader("f")
	bigLog(a, 8)
	h.announce("f", w, 9, "V2")
	done := make(chan struct{})
	go func() {
		h.rl.CloseRoomAfterQueue("f", 4421, "handoff")
		close(done)
	}()
	slow.start()
	before, hv := slow.framesToHostVersion()
	if countEntries(before) != 9 || hv.Version != "V2" {
		t.Fatalf("entries %d, event %+v", countEntries(before), hv)
	}
	slow.wantClose(websocket.StatusCode(4421))
	<-done
}

func TestQueuedCloseClosesAStuckConnectionAfterTheTimeLimit(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		slowConfig(c)
		c.CloseGrace = 200 * time.Millisecond
	})
	a, _ := h.seedRoom("f", "a", "seed")
	a.role()
	slow := h.slowReader("f")
	bigLog(a, 8)
	start := time.Now()
	h.rl.CloseRoomAfterQueue("f", 4410, "server stops")
	took := time.Since(start)
	if took < 150*time.Millisecond || took > 2*time.Second {
		t.Fatalf("the close took %v, want about the time limit of 200 ms", took)
	}
	slow.start()
	slow.waitClose()
	eventually(t, "the room has no connection", func() bool { return h.info("f").Conns == 0 })
}

func TestQueuedCloseOfAnIdleRoomClosesAtOnce(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.CloseGrace = 5 * time.Second })
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	b, _, _ := h.joinLive("f", "b", false)
	h.announce("f", w, 1, "V2")
	start := time.Now()
	h.rl.CloseAllAfterQueue(4410, "server stops")
	if time.Since(start) > 2*time.Second {
		t.Fatalf("the close of idle connections took %v", time.Since(start))
	}
	for _, c := range []*client{a, b} {
		_, hv := c.framesToHostVersion()
		if hv.Version != "V2" {
			t.Fatalf("%s: event %+v", c.user, hv)
		}
		c.wantClose(websocket.StatusCode(4410))
	}
}

func TestCloseAllAfterQueueRefusesANewJoin(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.seedRoom("f", "a", "seed")
	a.role()
	h.rl.CloseAllAfterQueue(4410, "server stops")
	c := h.connect("f", "late", true)
	c.wantClose(websocket.StatusCode(4410))
}
