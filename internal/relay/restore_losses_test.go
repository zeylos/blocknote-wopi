package relay

import (
	"testing"
	"time"
)

const lossSeedTimeout = 150 * time.Millisecond

func lossHarness(t *testing.T, mod func(*Config)) (*harness, *fakeRestore) {
	t.Helper()
	return restoreHarness(t, func(c *Config) {
		c.SeedTimeout = 5 * time.Second
		c.RestoreSeedTimeout = lossSeedTimeout
		c.RestoreRefusedWait = 100 * time.Millisecond
		if mod != nil {
			mod(c)
		}
	})
}

// sessionToken is the token of a writer with a session id.
func sessionToken(user, session string) string {
	return "f;" + user + ";" + user + ";w;3600000;;" + session
}

// seederGone waits until the room has no seeder.
func (h *harness) seederGone() {
	h.t.Helper()
	eventually(h.t, "no seeder", func() bool { return h.info("f").SeederUserID == "" })
}

// seedRequests starts a reader that sends each SEED_REQUEST of c to the returned channel.
func seedRequests(c *client) <-chan sSeedRequest {
	out := make(chan sSeedRequest, 16)
	go func() {
		for f := range c.in {
			if sr, ok := f.(sSeedRequest); ok {
				out <- sr
			}
		}
	}()
	return out
}

func TestRestoreSeederThatDropsOneTimeAndComesBackRestores(t *testing.T) {
	h, _ := lossHarness(t, nil)
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	expect[sSeedRequest](x)
	b := h.connect("f", "b", true)
	expect[sWelcome](b)
	x.close()
	h.seederGone()
	x2 := h.claim("x", e1, "ok-V1", false)
	w := expect[sWelcome](x2)
	if !w.restore || w.epoch != e1 {
		t.Fatalf("WELCOME %+v, want the restore seeder of E1 again", w)
	}
	x2.restoreSeed(w, "state-x")
	if in := h.info("f"); in.State != "live" || in.Epoch != e1 {
		t.Fatalf("room %+v, want live with the epoch E1", in)
	}
}

func TestRestoreSeederWhoseSocketIsReplacedBeforeTheServerSeesTheDropRestores(t *testing.T) {
	h, _ := lossHarness(t, nil)
	o := joinOpts{token: sessionToken("x", "s1"), epoch: e1, instance: "old", next: 3, hostVersion: "ok-V1"}
	x := h.connectOpts(o, "x")
	expect[sWelcome](x)
	expect[sSeedRequest](x)
	x2 := h.connectOpts(o, "x")
	w := expect[sWelcome](x2)
	if !w.restore || w.epoch != e1 {
		t.Fatalf("WELCOME %+v, want the restore seeder of E1 for the new socket", w)
	}
	x2.restoreSeed(w, "state-x")
	if in := h.info("f"); in.State != "live" || in.Epoch != e1 {
		t.Fatalf("room %+v, want live with the epoch E1", in)
	}
}

func TestSessionThatLosesTwoRestoreSeedsIsNotAskedAgainAndTheRoomSeedsFromTheFile(t *testing.T) {
	h, f := lossHarness(t, nil)
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	expect[sSeedRequest](x)
	b := h.connect("f", "b", true)
	expect[sWelcome](b)
	got := seedRequests(b)
	x.close()
	h.seederGone()
	x = h.claim("x", e1, "ok-V1", false)
	if w := expect[sWelcome](x); !w.restore {
		t.Fatalf("WELCOME %+v, want the second restore seed of x", w)
	}
	x.close()
	select {
	case sr := <-got:
		if sr.mode != seedFromFile {
			t.Fatalf("SEED_REQUEST %+v, want a file seed", sr)
		}
	case <-time.After(wait):
		t.Fatal("b got no file seed after two lost restore seeds of x")
	}
	calls := len(f.calls())
	x = h.claim("x", e1, "ok-V1", false)
	if w := expect[sWelcome](x); w.restore || w.epoch == e1 {
		t.Fatalf("WELCOME %+v, want no restore for x in the same wait", w)
	}
	if n := len(f.calls()); n != calls {
		t.Fatalf("the check ran %d times for x after its second loss, want none", n-calls)
	}
}

func TestRestoreSeedsInOneWaitAreThreeAtMost(t *testing.T) {
	h, _ := lossHarness(t, func(c *Config) { c.RestoreSeedTimeout = time.Minute })
	names := []string{"x", "y", "z", "w"}
	clients := map[string]*client{}
	for _, n := range names {
		clients[n] = h.claim(n, e1, "ok-V"+n, false)
		expect[sWelcome](clients[n])
	}
	got := seedRequests(clients["w"])
	expect[sSeedRequest](clients["x"])
	for _, n := range []string{"x", "y", "z"} {
		if n != "x" {
			until(clients[n], func(sSeedRequest) bool { return true })
		}
		if id := h.info("f").SeederUserID; id != n {
			t.Fatalf("seeder %q, want %q", id, n)
		}
		clients[n].close()
	}
	sr := <-got
	if sr.mode != seedFromFile {
		t.Fatalf("SEED_REQUEST %+v of w, want a file seed after the third lost restore seed", sr)
	}
	if in := h.info("f"); in.Epoch == e1 || in.SeederUserID != "w" {
		t.Fatalf("room %+v, want a new epoch with w as the seeder", in)
	}
}

func TestSessionWithALostSeedDoesNotTakeTheThirdRestoreSeed(t *testing.T) {
	h, f := lossHarness(t, func(c *Config) { c.RestoreSeedTimeout = time.Minute })
	x := h.claim("x", e1, "ok-Vx", false)
	expect[sWelcome](x)
	expect[sSeedRequest](x)
	y := h.claim("y", e1, "ok-Vy", false)
	expect[sWelcome](y)
	b := h.connect("f", "b", true)
	expect[sWelcome](b)
	got := seedRequests(b)
	x.close()
	until(y, func(sSeedRequest) bool { return true })
	y.close()
	h.seederGone()
	calls := len(f.calls())
	x2 := h.claim("x", e1, "ok-Vx", false)
	if w := expect[sWelcome](x2); w.restore {
		t.Fatalf("WELCOME %+v, want no restore: x lost a seed and a seed of y was lost", w)
	}
	if n := len(f.calls()); n != calls {
		t.Fatalf("the check ran %d times for x, want none", n-calls)
	}
	if sr := <-got; sr.mode != seedFromFile {
		t.Fatalf("SEED_REQUEST %+v, want a file seed", sr)
	}
}

func TestRestoreSeedHasItsOwnShorterTimeout(t *testing.T) {
	h, _ := lossHarness(t, func(c *Config) { c.SeedTimeout = 3 * time.Second })
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	expect[sSeedRequest](x)
	start := time.Now()
	x.wantClose(statusTimeout)
	if d := time.Since(start); d < lossSeedTimeout/2 || d > time.Second {
		t.Fatalf("the restore seeder was closed after %v, want about %v", d, lossSeedTimeout)
	}
	a, _ := h.join("g", "a", true)
	expect[sSeedRequest](a)
	a.quiet(3 * lossSeedTimeout)
	if in, _ := h.rl.RoomInfo("g"); in.SeederUserID != "a" {
		t.Fatalf("room %+v, want the seeder from the file to stay: it has SeedTimeout", in)
	}
}

func TestRestoreSeedTimeoutRestartsAtEachUpdateOfTheSeeder(t *testing.T) {
	h, _ := lossHarness(t, nil)
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	sr := expect[sSeedRequest](x)
	x.gen = sr.gen
	for range 8 {
		time.Sleep(lossSeedTimeout / 2)
		x.update([]byte("part"))
	}
	if id := h.info("f").SeederUserID; id != "x" {
		t.Fatalf("seeder %q after %v of updates, want x", id, 4*lossSeedTimeout)
	}
	x.wantClose(statusTimeout)
}

func TestRestoreSeedTimeoutIsNeverAboveSeedTimeout(t *testing.T) {
	cfg := Config{SeedTimeout: time.Second}.withDefaults()
	if cfg.RestoreSeedTimeout != time.Second {
		t.Fatalf("RestoreSeedTimeout %v, want 1s", cfg.RestoreSeedTimeout)
	}
	if got := (Config{}).withDefaults().RestoreSeedTimeout; got != 10*time.Second {
		t.Fatalf("default RestoreSeedTimeout %v, want 10s", got)
	}
}

// With the defaults (RestoreSeedTimeout 10 s) the loop ends 2 x 10 s after the first restore seed.
func TestHostileRestoreSeederLoopEndsInAFileSeedAfterTwoRestoreTimeouts(t *testing.T) {
	h, f := lossHarness(t, nil)
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	expect[sSeedRequest](x)
	b := h.connect("f", "b", true)
	expect[sWelcome](b)
	got := seedRequests(b)
	start := time.Now()
	restores := 1
	for {
		x.waitClose()
		x = h.claim("x", e1, "ok-V1", false)
		w := expect[sWelcome](x)
		if !w.restore {
			break
		}
		restores++
		expect[sSeedRequest](x)
	}
	var sr sSeedRequest
	select {
	case sr = <-got:
	case <-time.After(wait):
		t.Fatal("b got no SEED_REQUEST")
	}
	elapsed := time.Since(start)
	if sr.mode != seedFromFile || restores != 2 {
		t.Fatalf("SEED_REQUEST %+v after %d restore seeds, want a file seed after 2", sr, restores)
	}
	if elapsed < 2*lossSeedTimeout-lossSeedTimeout/2 || elapsed > 2*lossSeedTimeout+time.Second {
		t.Fatalf("the file seed came after %v, want about %v", elapsed, 2*lossSeedTimeout)
	}
	if n := len(f.calls()); n != 2 {
		t.Fatalf("the check ran %d times, want 2", n)
	}
}

func TestLostRestoreSeederHasTheReturnWaitOfTheWindowAndNotTheRefusedWait(t *testing.T) {
	h, _ := lossHarness(t, func(c *Config) { c.RestoreWindow = 800 * time.Millisecond })
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	expect[sSeedRequest](x)
	b := h.connect("f", "b", true)
	expect[sWelcome](b)
	x.close()
	time.Sleep(300 * time.Millisecond)
	x2 := h.claim("x", e1, "ok-V1", false)
	if w := expect[sWelcome](x2); !w.restore {
		t.Fatalf("WELCOME %+v, want a restore seed: x came back inside the return wait", w)
	}
}
