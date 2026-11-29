package relay

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

// e1 and e2 have the form of an epoch that the relay makes.
const (
	e1 = "e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"
	e2 = "e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2e2"
)

// fakeRestore is a restore check that a test controls. A claim with a host version that starts with "ok"
// passes, and the verified version is the host version.
type fakeRestore struct {
	mu   sync.Mutex
	reqs []RestoreRequest
	gate chan struct{}
	// gates blocks the calls with a given host version until the channel closes.
	gates map[string]chan struct{}

	// errs is the number of next calls that fail with a host error.
	errs int

	restored []restored
}

var errHostDown = errors.New("host down")

type restored struct{ file, epoch, version string }

func (f *fakeRestore) check(ctx context.Context, rq RestoreRequest) (string, error) {
	f.mu.Lock()
	f.reqs = append(f.reqs, rq)
	if f.errs > 0 {
		f.errs--
		f.mu.Unlock()
		return "", errHostDown
	}
	gate := f.gate
	if g, ok := f.gates[rq.HostVersion]; ok {
		gate = g
	}
	f.mu.Unlock()
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	if strings.HasPrefix(rq.HostVersion, "ok") {
		return rq.HostVersion, nil
	}
	return "", nil
}

// failNext makes the next n calls of the check fail with a host error.
func (f *fakeRestore) failNext(n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.errs = n
}

func (f *fakeRestore) setGate(g chan struct{}) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gate = g
}

func (f *fakeRestore) gateVersion(version string, g chan struct{}) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.gates == nil {
		f.gates = map[string]chan struct{}{}
	}
	f.gates[version] = g
}

func (f *fakeRestore) onRestored(file, epoch, version string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.restored = append(f.restored, restored{file, epoch, version})
}

func (f *fakeRestore) calls() []RestoreRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]RestoreRequest(nil), f.reqs...)
}

func (f *fakeRestore) restoredList() []restored {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]restored(nil), f.restored...)
}

func (f *fakeRestore) options() []Option {
	return []Option{WithRestoreCheck(f.check), WithOnRestored(f.onRestored)}
}

func restoreHarness(t *testing.T, mod func(*Config)) (*harness, *fakeRestore) {
	t.Helper()
	f := &fakeRestore{}
	return newHarness(t, mod, f.options()...), f
}

// claim sends a JOIN of a writer that holds the epoch e1 at the position 3.
func (h *harness) claim(user, epoch, hostVersion string, unsaved bool) *client {
	h.t.Helper()
	o := joinOpts{token: tok("f", user, true), epoch: epoch, instance: "old-instance", next: 3, hostVersion: hostVersion}
	if unsaved {
		o.unsaved = 1
	}
	return h.connectOpts(o, user)
}

// until reads frames up to the first one of type T that satisfies match.
func until[T any](c *client, match func(T) bool) T {
	c.t.Helper()
	for {
		if v, ok := c.next().(T); ok && (match == nil || match(v)) {
			return v
		}
	}
}

// restoreSeed runs the seed of a restore seeder that has read its WELCOME and sends the updates.
func (c *client) restoreSeed(w sWelcome, updates ...string) {
	c.t.Helper()
	sr := expect[sSeedRequest](c)
	if sr.mode != seedFromRestore || sr.gen != w.gen {
		c.t.Fatalf("%s: SEED_REQUEST %+v, want mode 1 and gen %d", c.user, sr, w.gen)
	}
	c.gen = sr.gen
	for _, u := range updates {
		c.update([]byte(u))
	}
	c.send(encSeeded(c.gen))
	until(c, func(sSynced) bool { return true })
}

func (h *harness) waitState(file, state string) {
	h.t.Helper()
	eventually(h.t, "room state "+state, func() bool { return h.info(file).State == state })
}

func TestRestoreSeedKeepsTheEpochOfThePage(t *testing.T) {
	for _, unsaved := range []bool{false, true} {
		name := "saved"
		if unsaved {
			name = "unsaved"
		}
		t.Run(name, func(t *testing.T) { checkRestoreSeedKeepsEpoch(t, unsaved) })
	}
}

func checkRestoreSeedKeepsEpoch(t *testing.T, unsaved bool) {
	h, f := restoreHarness(t, nil)
	a := h.claim("a", e1, "ok-V1", unsaved)
	w := expect[sWelcome](a)
	if w.state != 1 || w.epoch != e1 || !w.restore || w.resume || !w.canWrite {
		t.Fatalf("WELCOME %+v, want a restore seeder of epoch E1 in state waiting", w)
	}
	a.restoreSeed(w, "state-a")
	_, hv := a.framesToHostVersion()
	if hv.Version != "ok-V1" || hv.Epoch != e1 || hv.Instance != w.instance || hv.CoverPos != 1 || hv.Saved == unsaved {
		t.Fatalf("host-version %+v, want ok-V1 at position 1, saved %v", hv, !unsaved)
	}
	checkRestoredRoom(t, h, f, unsaved)
}

func checkRestoredRoom(t *testing.T, h *harness, f *fakeRestore, unsaved bool) {
	in := h.info("f")
	if in.State != "live" || in.Epoch != e1 || in.Edited != unsaved {
		t.Fatalf("room %+v, want live, epoch E1, edited %v", in, unsaved)
	}
	if got := f.restoredList(); len(got) != 1 || got[0] != (restored{"f", e1, "ok-V1"}) {
		t.Fatalf("restored calls %+v", got)
	}
}

func TestRestoreSeedAsksTheCheckWithTheFieldsOfTheJoin(t *testing.T) {
	h, f := restoreHarness(t, nil)
	a := h.claim("a", e1, "ok-V1", true)
	expect[sWelcome](a)
	calls := f.calls()
	want := RestoreRequest{
		Token: tok("f", "a", true), FileID: "f", Epoch: e1, Instance: "old-instance", Next: 3, HostVersion: "ok-V1", Unsaved: true,
	}
	if len(calls) != 1 || calls[0] != want {
		t.Fatalf("calls %+v, want %+v", calls, want)
	}
}

func TestPageThatJoinsARestoredRoomGetsTheSeedAsReplay(t *testing.T) {
	h, _ := restoreHarness(t, nil)
	a := h.claim("a", e1, "ok-V1", false)
	w := expect[sWelcome](a)
	a.restoreSeed(w, "s1", "s2")
	b, bw, entries := h.joinLive("f", "b", true)
	if bw.epoch != e1 || bw.resume || bw.restore {
		t.Fatalf("WELCOME of the second page %+v, want epoch E1, no resume, no restore", bw)
	}
	if got := payloads(entries); len(got) != 2 || got[0] != "s1" || got[1] != "s2" {
		t.Fatalf("replay %v, want the entries of the seed", got)
	}
	_, hv := b.framesToHostVersion()
	if hv.Version != "ok-V1" {
		t.Fatalf("host-version %+v", hv)
	}
}

func TestOnlyTheSeederOfARestoreGetsRestoreInWelcome(t *testing.T) {
	h, f := restoreHarness(t, nil)
	a := h.claim("a", e1, "ok-V1", false)
	expect[sWelcome](a)
	b := h.claim("b", e1, "ok-V1", false)
	bw := expect[sWelcome](b)
	if bw.restore || bw.state != 1 || bw.epoch != e1 {
		t.Fatalf("WELCOME of b %+v, want state waiting, epoch E1, restore 0", bw)
	}
	if n := len(f.calls()); n != 1 {
		t.Fatalf("the check ran %d times, want one: a seed was in progress for b", n)
	}
}

func TestJoinThatTheCheckRefusesGetsAFileSeedWithANewEpoch(t *testing.T) {
	h, f := restoreHarness(t, nil)
	a := h.claim("a", e1, "stale", false)
	w := expect[sWelcome](a)
	if w.restore || w.epoch == e1 || w.epoch == "" || w.state != 1 {
		t.Fatalf("WELCOME %+v, want a file seed with a new epoch", w)
	}
	if sr := expect[sSeedRequest](a); sr.mode != seedFromFile {
		t.Fatalf("SEED_REQUEST %+v, want mode 0", sr)
	}
	if n := len(f.calls()); n != 1 {
		t.Fatalf("the check ran %d times, want 1", n)
	}
}

func TestCheckIsNotAskedWhenTheRuleOfTheJoinIsNotMet(t *testing.T) {
	tests := []struct {
		name string
		opts joinOpts
	}{
		{"no epoch", joinOpts{token: tok("f", "a", true), hostVersion: "ok-V1"}},
		{"no host version", joinOpts{token: tok("f", "a", true), epoch: e1}},
		{"reader", joinOpts{token: tok("f", "a", false), epoch: e1, hostVersion: "ok-V1"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h, f := restoreHarness(t, nil)
			c := h.connectOpts(tt.opts, "a")
			w := expect[sWelcome](c)
			if w.restore || w.epoch == e1 {
				t.Fatalf("WELCOME %+v, want no restore", w)
			}
			if n := len(f.calls()); n != 0 {
				t.Fatalf("the check ran %d times, want none", n)
			}
		})
	}
}

func TestCheckIsNotAskedWhenTheRoomHasAnEpoch(t *testing.T) {
	h, f := restoreHarness(t, nil)
	h.seedRoom("f", "a", "seed")
	c := h.claim("b", e1, "ok-V1", false)
	w := expect[sWelcome](c)
	if w.restore || w.state != 2 || w.epoch == e1 {
		t.Fatalf("WELCOME %+v, want a live room of another epoch", w)
	}
	if n := len(f.calls()); n != 0 {
		t.Fatalf("the check ran %d times, want none", n)
	}
}

func TestCheckThatDoesNotEndInTimeGivesNoRestore(t *testing.T) {
	h, f := restoreHarness(t, func(c *Config) { c.RestoreCheckTimeout = 100 * time.Millisecond })
	gate := make(chan struct{})
	f.setGate(gate)
	t.Cleanup(func() { close(gate) })
	a := h.claim("a", e1, "ok-V1", false)
	w := expect[sWelcome](a)
	if w.restore || w.epoch == e1 {
		t.Fatalf("WELCOME %+v, want a file seed after the time limit", w)
	}
}

func TestCheckThatIgnoresItsContextStillEndsAtTheTimeLimit(t *testing.T) {
	block := make(chan struct{})
	t.Cleanup(func() { close(block) })
	h := newHarness(t, func(c *Config) { c.RestoreCheckTimeout = 100 * time.Millisecond },
		WithRestoreCheck(func(context.Context, RestoreRequest) (string, error) { <-block; return "ok", nil }))
	a := h.claim("a", e1, "ok-V1", false)
	if w := expect[sWelcome](a); w.restore {
		t.Fatalf("WELCOME %+v, want no restore", w)
	}
}

// Two JOIN with a valid claim reach the room at the same moment. The room starts one restore seed.
func TestTwoJoinsAtTheSameMomentStartOneRestoreSeed(t *testing.T) {
	h, f := restoreHarness(t, nil)
	gate := make(chan struct{})
	f.setGate(gate)
	a := h.claim("a", e1, "ok-V1", false)
	b := h.claim("b", e1, "ok-V1", false)
	eventually(t, "both checks started", func() bool { return len(f.calls()) == 2 })
	close(gate)

	wa, wb := expect[sWelcome](a), expect[sWelcome](b)
	seeders := 0
	for _, w := range []sWelcome{wa, wb} {
		if w.restore {
			seeders++
		}
		if w.epoch != e1 || w.state != 1 {
			t.Fatalf("WELCOME %+v, want state waiting and epoch E1", w)
		}
	}
	if seeders != 1 {
		t.Fatalf("%d restore seeders, want 1", seeders)
	}
	in := h.info("f")
	if in.Gen != wa.gen && in.Gen != wb.gen || in.Epoch != e1 {
		t.Fatalf("room %+v", in)
	}
}

// The result of the check is stale when another JOIN started a seed while the check ran.
func TestResultOfTheCheckIsIgnoredWhenTheRoomStartedASeedMeanwhile(t *testing.T) {
	h, f := restoreHarness(t, nil)
	gate := make(chan struct{})
	f.setGate(gate)
	a := h.claim("a", e1, "ok-V1", false)
	eventually(t, "the check started", func() bool { return len(f.calls()) == 1 })
	b := h.connectOpts(joinOpts{token: tok("f", "b", true)}, "b")
	wb := expect[sWelcome](b)
	if wb.restore || wb.epoch == e1 || wb.epoch == "" {
		t.Fatalf("WELCOME of b %+v, want a file seed", wb)
	}
	close(gate)
	wa := expect[sWelcome](a)
	if wa.restore || wa.epoch != wb.epoch || wa.state != 1 {
		t.Fatalf("WELCOME of a %+v, want to wait for the seed of b with the epoch %s", wa, wb.epoch)
	}
	if in := h.info("f"); in.SeederUserID != "b" {
		t.Fatalf("seeder %q, want b", in.SeederUserID)
	}
}

func TestReaderThatJoinsFirstDoesNotSeedAndSeesTheRestore(t *testing.T) {
	h, _ := restoreHarness(t, nil)
	r, rw := h.join("f", "r", false)
	if rw.state != 0 {
		t.Fatalf("WELCOME of the reader %+v, want state solo", rw)
	}
	a := h.claim("a", e1, "ok-V1", false)
	w := expect[sWelcome](a)
	if !w.restore {
		t.Fatalf("WELCOME %+v, want a restore seeder", w)
	}
	if rs := expect[sReset](r); rs.state != 1 || rs.epoch != e1 {
		t.Fatalf("RESET of the reader %+v, want waiting and epoch E1", rs)
	}
	a.restoreSeed(w, "s1")
	if rs := until(r, func(sReset) bool { return true }); rs.state != 2 || rs.epoch != e1 {
		t.Fatalf("RESET of the reader %+v, want live and epoch E1", rs)
	}
	if got := payloads(r.replay()); len(got) != 1 || got[0] != "s1" {
		t.Fatalf("replay of the reader %v", got)
	}
}

// After a restore, the page of the same epoch and the old instance gets no resume and the replay from the base.
func TestPageOfTheSameEpochAndAnOldInstanceGetsNoResume(t *testing.T) {
	h, _ := restoreHarness(t, nil)
	a := h.claim("a", e1, "ok-V1", false)
	w := expect[sWelcome](a)
	a.restoreSeed(w, "s1", "s2")
	o := joinOpts{token: tok("f", "b", true), epoch: e1, instance: "old-instance", next: 2}
	b := h.connectOpts(o, "b")
	bw := expect[sWelcome](b)
	if bw.resume || bw.epoch != e1 || bw.state != 2 {
		t.Fatalf("WELCOME %+v, want no resume", bw)
	}
	if got := payloads(b.replay()); len(got) != 2 {
		t.Fatalf("replay %v, want both entries of the seed", got)
	}
	o = joinOpts{token: tok("f", "c", true), epoch: e1, instance: bw.instance, next: 2}
	c := h.connectOpts(o, "c")
	if cw := expect[sWelcome](c); !cw.resume {
		t.Fatalf("WELCOME %+v, want a resume with the instance of the restored room", cw)
	}
}

func TestPushOfARestoredRoomFollowsTheEditedRule(t *testing.T) {
	for _, unsaved := range []bool{false, true} {
		h, _ := restoreHarness(t, nil)
		a := h.claim("a", e1, "ok-V1", unsaved)
		w := expect[sWelcome](a)
		a.restoreSeed(w, "s1")
		var stored bool
		res := h.rl.IfEdited("f", e1, 1, func(pos uint64, instance string) bool {
			stored = pos == 1 && instance == w.instance
			return true
		})
		want := PushUnedited
		if unsaved {
			want = PushStored
		}
		if res != want || stored != unsaved {
			t.Fatalf("unsaved %v: push result %v and stored %v, want %v", unsaved, res, stored, want)
		}
	}
}

func TestRestoreWindowHoldsTheFileSeedForAWriterWithNoClaim(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) { c.RestoreWindow = 400 * time.Millisecond })
	a := h.connectOpts(joinOpts{token: tok("f", "a", true)}, "a")
	wa := expect[sWelcome](a)
	if wa.state != 1 || wa.epoch != "" || wa.restore {
		t.Fatalf("WELCOME of a %+v, want state waiting with no epoch", wa)
	}
	a.quiet(100 * time.Millisecond)

	b := h.claim("b", e1, "ok-V1", false)
	wb := expect[sWelcome](b)
	if !wb.restore || wb.epoch != e1 {
		t.Fatalf("WELCOME of b %+v, want a restore seeder", wb)
	}
	if rs := expect[sReset](a); rs.epoch != e1 || rs.state != 1 {
		t.Fatalf("RESET of a %+v, want waiting and epoch E1", rs)
	}
	b.restoreSeed(wb, "s1")
	until(a, func(sReset) bool { return true })
	if got := payloads(a.replay()); len(got) != 1 || got[0] != "s1" {
		t.Fatalf("replay of a %v", got)
	}
	if in := h.info("f"); in.Epoch != e1 {
		t.Fatalf("epoch %q, want E1", in.Epoch)
	}
}

func TestRestoreWindowEndsWithAFileSeedByTheFirstWriter(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) {
		c.RestoreWindow = 300 * time.Millisecond
		c.RestoreRefusedWait = 100 * time.Millisecond
	})
	a := h.claim("a", e1, "stale", false)
	wa := expect[sWelcome](a)
	if wa.state != 1 || wa.epoch != "" {
		t.Fatalf("WELCOME %+v, want to wait", wa)
	}
	b := h.connectOpts(joinOpts{token: tok("f", "b", true)}, "b")
	expect[sWelcome](b)

	rs := expect[sReset](a)
	sr := expect[sSeedRequest](a)
	if rs.epoch == "" || rs.epoch == e1 || sr.mode != seedFromFile || sr.gen != rs.gen {
		t.Fatalf("RESET %+v and SEED_REQUEST %+v, want a file seed with a new epoch", rs, sr)
	}
	if in := h.info("f"); in.SeederUserID != "a" {
		t.Fatalf("seeder %q, want a: the first writer in join order", in.SeederUserID)
	}
}

func TestJoinAfterTheWindowStartsAFileSeedAtOnce(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) { c.RestoreWindow = time.Minute })
	h.rl.windowFrom.Store(h.rl.now().Add(-time.Hour).UnixNano())
	a := h.connectOpts(joinOpts{token: tok("f", "a", true)}, "a")
	w := expect[sWelcome](a)
	if w.restore || w.state != 1 || w.epoch == "" {
		t.Fatalf("WELCOME %+v, want a file seed at once", w)
	}
	expect[sSeedRequest](a)
}

func TestRefusedJoinWithAnEpochWaitsAndAValidClaimRestores(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) {
		c.RestoreWindow = time.Minute
		c.RestoreRefusedWait = 400 * time.Millisecond
	})
	h.rl.windowFrom.Store(h.rl.now().Add(-time.Hour).UnixNano())
	a := h.claim("a", e1, "stale", false)
	wa := expect[sWelcome](a)
	if wa.state != 1 || wa.epoch != "" {
		t.Fatalf("WELCOME of a %+v, want to wait", wa)
	}
	a.quiet(100 * time.Millisecond)
	b := h.claim("b", e1, "ok-V1", true)
	wb := expect[sWelcome](b)
	if !wb.restore {
		t.Fatalf("WELCOME of b %+v, want a restore seeder", wb)
	}
	expect[sReset](a)
}

func TestRefusedJoinWithAnEpochEndsInAFileSeedAfterTheWait(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) {
		c.RestoreWindow = time.Minute
		c.RestoreRefusedWait = 200 * time.Millisecond
	})
	h.rl.windowFrom.Store(h.rl.now().Add(-time.Hour).UnixNano())
	start := time.Now()
	a := h.claim("a", e1, "stale", false)
	expect[sWelcome](a)
	rs := expect[sReset](a)
	if elapsed := time.Since(start); elapsed < 150*time.Millisecond {
		t.Fatalf("the file seed started after %v, want a wait of the refused wait", elapsed)
	}
	if sr := expect[sSeedRequest](a); sr.mode != seedFromFile || rs.epoch == e1 || rs.epoch == "" {
		t.Fatalf("RESET %+v and SEED_REQUEST %+v, want a file seed with a new epoch", rs, sr)
	}
}

func TestWindowOffStartsAFileSeedAtOnce(t *testing.T) {
	h, _ := restoreHarness(t, nil)
	a := h.claim("a", e1, "stale", false)
	w := expect[sWelcome](a)
	if w.epoch == "" || w.epoch == e1 || w.restore {
		t.Fatalf("WELCOME %+v, want a file seed at once", w)
	}
}

func TestReaderInTheWindowStaysSoloAndNeverSeeds(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) { c.RestoreWindow = 300 * time.Millisecond })
	r, rw := h.join("f", "r", false)
	if rw.state != 0 {
		t.Fatalf("WELCOME %+v, want solo", rw)
	}
	r.quiet(450 * time.Millisecond)
	if in := h.info("f"); in.State != "solo" || in.SeederUserID != "" {
		t.Fatalf("room %+v, want solo with no seeder", in)
	}
}

func TestWaitEndsWithNoWriterAndTheRoomGoesSolo(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) { c.RestoreWindow = 250 * time.Millisecond })
	r, _ := h.join("f", "r", false)
	a := h.connectOpts(joinOpts{token: tok("f", "a", true)}, "a")
	expect[sWelcome](a)
	expect[sReset](r)
	a.close()
	eventually(t, "the room goes solo", func() bool { return h.info("f").State == "solo" })
	if rs := until(r, func(sReset) bool { return true }); rs.state != 0 {
		t.Fatalf("RESET %+v, want solo", rs)
	}
}

// The restore seeder leaves before SEEDED. The room keeps the epoch and asks the check again.
func TestSeederThatLeavesBeforeSeededGivesTheRestoreToAnotherWriterOfTheEpoch(t *testing.T) {
	h, f := restoreHarness(t, nil)
	a := h.claim("a", e1, "ok-V1", false)
	wa := expect[sWelcome](a)
	expect[sSeedRequest](a)
	b := h.claim("b", e1, "ok-V2", true)
	wb := expect[sWelcome](b)
	if wb.restore || wb.epoch != e1 {
		t.Fatalf("WELCOME of b %+v", wb)
	}
	a.update2(wa, "partial")
	a.close()

	rs := expect[sReset](b)
	if rs.epoch != e1 || rs.state != 1 || rs.gen <= wa.gen {
		t.Fatalf("RESET %+v, want waiting, epoch E1, and a new gen", rs)
	}
	sr := until(b, func(sSeedRequest) bool { return true })
	if sr.mode != seedFromRestore || sr.gen < rs.gen {
		t.Fatalf("SEED_REQUEST %+v, want a restore seed with a gen not below the gen of the first RESET", sr)
	}
	b.gen = sr.gen
	b.update([]byte("state-b"))
	b.send(encSeeded(b.gen))
	until(b, func(sSynced) bool { return true })
	in := h.info("f")
	if in.State != "live" || in.Epoch != e1 || in.Head != 1 || !in.Edited {
		t.Fatalf("room %+v, want live, epoch E1, only the seed of b, edited", in)
	}
	if got := f.restoredList(); len(got) != 1 || got[0] != (restored{"f", e1, "ok-V2"}) {
		t.Fatalf("restored %+v, want the version that b proved", got)
	}
	if n := len(f.calls()); n != 2 {
		t.Fatalf("the check ran %d times, want 2 (a at its JOIN, b after the loss of the seeder)", n)
	}
}

func (c *client) update2(w sWelcome, data string) {
	c.t.Helper()
	c.gen = w.gen
	c.update([]byte(data))
}

func TestSeederThatLeavesAndNobodyPassesStartsAFileSeedWithANewEpoch(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) { c.SeedTimeout = 300 * time.Millisecond })
	a := h.claim("a", e1, "ok-V1", false)
	expect[sWelcome](a)
	expect[sSeedRequest](a)
	b := h.connectOpts(joinOpts{token: tok("f", "b", true), epoch: e1, hostVersion: "stale"}, "b")
	wb := expect[sWelcome](b)
	if wb.epoch != e1 || wb.restore {
		t.Fatalf("WELCOME of b %+v", wb)
	}
	a.close()
	rs := expect[sReset](b)
	if rs.epoch != e1 || rs.state != 1 {
		t.Fatalf("RESET %+v, want waiting with the epoch E1", rs)
	}
	rs2 := expect[sReset](b)
	sr := expect[sSeedRequest](b)
	if rs2.epoch == e1 || rs2.epoch == "" || sr.mode != seedFromFile || sr.gen != rs2.gen {
		t.Fatalf("RESET %+v and SEED_REQUEST %+v, want a file seed with a new epoch", rs2, sr)
	}
}

func TestRestoreSeederThatTimesOutIsTreatedAsLost(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) { c.SeedTimeout = 200 * time.Millisecond })
	a := h.claim("a", e1, "ok-V1", false)
	expect[sWelcome](a)
	expect[sSeedRequest](a)
	b := h.claim("b", e1, "ok-V2", false)
	expect[sWelcome](b)
	a.wantClose(statusTimeout)
	until(b, func(sReset) bool { return true })
	if sr := until(b, func(sSeedRequest) bool { return true }); sr.mode != seedFromRestore {
		t.Fatalf("SEED_REQUEST %+v, want the restore seed of b", sr)
	}
}

func TestCheckIsNotAskedForAnotherEpochWhileTheRoomWaitsForARestore(t *testing.T) {
	h, f := restoreHarness(t, func(c *Config) { c.SeedTimeout = time.Minute })
	a := h.claim("a", e1, "ok-V1", false)
	expect[sWelcome](a)
	expect[sSeedRequest](a)
	r, _ := h.join("f", "r", false)
	a.close()
	until(r, func(sReset) bool { return true })
	h.waitState("f", "waiting")
	before := len(f.calls())
	b := h.claim("b", e2, "ok-V9", false)
	wb := expect[sWelcome](b)
	if wb.restore || wb.epoch != e1 {
		t.Fatalf("WELCOME %+v, want to wait for the restore of E1", wb)
	}
	if got := len(f.calls()); got != before {
		t.Fatalf("the check ran %d times for the epoch E2, want none", got-before)
	}
}

func TestJoinWithAnotherEditorWhileTheRoomWaitsForARestoreDoesNotAskTheCheck(t *testing.T) {
	h, f := restoreHarness(t, func(c *Config) { c.SeedTimeout = time.Minute })
	a := h.claim("a", e1, "ok-V1", false)
	expect[sWelcome](a)
	expect[sSeedRequest](a)
	r, _ := h.join("f", "r", false)
	a.close()
	until(r, func(sReset) bool { return true })
	o := joinOpts{token: tok("f", "b", true), epoch: e1, hostVersion: "ok-V1", editor: "other"}
	b := h.connectOpts(o, "b")
	b.wantClose(statusEditor)
	if n := len(f.calls()); n != 1 {
		t.Fatalf("the check ran %d times, want only the first", n)
	}
}

// The answer of the check is stale when the room waits for a restore of another epoch when it comes.
func TestAnswerForAnotherEpochIsIgnoredWhenTheRoomWaitsForARestore(t *testing.T) {
	h, f := restoreHarness(t, func(c *Config) { c.SeedTimeout = time.Minute })
	gate := make(chan struct{})
	f.gateVersion("ok-x", gate)
	x := h.claim("x", e2, "ok-x", false)
	eventually(t, "the check of x started", func() bool { return len(f.calls()) == 1 })

	y := h.claim("y", e1, "ok-y", false)
	expect[sWelcome](y)
	expect[sSeedRequest](y)
	z := h.claim("z", e1, "stale-z", false)
	expect[sWelcome](z)
	y.close()
	rs := expect[sReset](z)
	if rs.epoch != e1 || rs.state != 1 {
		t.Fatalf("RESET %+v, want to wait for a restore of E1", rs)
	}
	eventually(t, "the check of z ran again", func() bool { return len(f.calls()) == 3 })

	close(gate)
	wx := expect[sWelcome](x)
	if wx.restore || wx.epoch != e1 || wx.state != 1 {
		t.Fatalf("WELCOME of x %+v, want to wait for the restore of E1: its answer is for E2", wx)
	}
	if in := h.info("f"); in.SeederUserID != "" || in.Epoch != e1 {
		t.Fatalf("room %+v, want no seeder and the epoch E1", in)
	}
}
