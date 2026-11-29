package relay

import (
	"testing"
	"time"
)

func undecidedHarness(t *testing.T, mod func(*Config)) (*harness, *fakeRestore) {
	t.Helper()
	return restoreHarness(t, func(c *Config) {
		c.RestoreWindow = 100 * time.Millisecond
		c.RestoreRetryDelay = 100 * time.Millisecond
		c.RestoreCheckTimeout = 300 * time.Millisecond
		c.RestoreRefusedWait = 2 * time.Second
		if mod != nil {
			mod(c)
		}
	})
}

func TestClaimThatFailsByAHostErrorIsAskedAgainAndRestores(t *testing.T) {
	h, f := undecidedHarness(t, nil)
	f.failNext(1)
	x := h.claim("x", e1, "ok-V1", false)
	if w := expect[sWelcome](x); w.state != 1 || w.epoch != "" || w.restore {
		t.Fatalf("WELCOME %+v, want to wait with no epoch: the claim is not decided", w)
	}
	sr := until(x, func(sSeedRequest) bool { return true })
	if sr.mode != seedFromRestore {
		t.Fatalf("SEED_REQUEST %+v, want a restore seed after the second call", sr)
	}
	x.gen = sr.gen
	x.update([]byte("state-x"))
	x.send(encSeeded(x.gen))
	until(x, func(sSynced) bool { return true })
	if in := h.info("f"); in.State != "live" || in.Epoch != e1 {
		t.Fatalf("room %+v, want live with the epoch E1", in)
	}
	if n := len(f.calls()); n != 2 {
		t.Fatalf("the check ran %d times, want 2", n)
	}
}

func TestClaimThatFailsTwiceGetsAFileSeedWhenTheWaitEndsAndIsAskedTwiceOnly(t *testing.T) {
	h, f := undecidedHarness(t, nil)
	f.failNext(5)
	start := time.Now()
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	sr := until(x, func(sSeedRequest) bool { return true })
	elapsed := time.Since(start)
	if sr.mode != seedFromFile {
		t.Fatalf("SEED_REQUEST %+v, want a file seed", sr)
	}
	if elapsed > time.Second {
		t.Fatalf("the file seed came after %v, want the wait of the retry (400 ms), not the refused wait (2 s)", elapsed)
	}
	if n := len(f.calls()); n != 2 {
		t.Fatalf("the check ran %d times, want 2: one retry", n)
	}
}

func TestClaimThatFailsByAHostErrorWithNoWindowGetsAFileSeedAtOnce(t *testing.T) {
	h, f := undecidedHarness(t, func(c *Config) { c.RestoreWindow = 0 })
	f.failNext(1)
	x := h.claim("x", e1, "ok-V1", false)
	if w := expect[sWelcome](x); w.state != 1 || w.epoch == "" || w.epoch == e1 {
		t.Fatalf("WELCOME %+v, want a file seed with a new epoch: the wait is off", w)
	}
	if sr := expect[sSeedRequest](x); sr.mode != seedFromFile {
		t.Fatalf("SEED_REQUEST %+v, want a file seed", sr)
	}
	x.quiet(300 * time.Millisecond)
	if n := len(f.calls()); n != 1 {
		t.Fatalf("the check ran %d times, want 1", n)
	}
}

func TestRetryDoesNotRunWhenAnotherClaimStartedARestoreSeed(t *testing.T) {
	h, f := undecidedHarness(t, nil)
	f.failNext(1)
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	y := h.claim("y", e1, "ok-V2", false)
	w := expect[sWelcome](y)
	if !w.restore {
		t.Fatalf("WELCOME %+v, want the restore seed for y", w)
	}
	time.Sleep(300 * time.Millisecond)
	if n := len(f.calls()); n != 2 {
		t.Fatalf("the check ran %d times, want 2: no retry of x while y seeds", n)
	}
}

func TestRetryDoesNotRunForAConnectionThatClosed(t *testing.T) {
	h, f := undecidedHarness(t, nil)
	f.failNext(1)
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	x.close()
	time.Sleep(300 * time.Millisecond)
	if n := len(f.calls()); n != 1 {
		t.Fatalf("the check ran %d times, want 1", n)
	}
}

func TestRefusedClaimIsNotAskedAgain(t *testing.T) {
	h, f := undecidedHarness(t, nil)
	x := h.claim("x", e1, "stale", false)
	expect[sWelcome](x)
	time.Sleep(300 * time.Millisecond)
	if n := len(f.calls()); n != 1 {
		t.Fatalf("the check ran %d times, want 1", n)
	}
}

func TestRetryCountsForTheHookLimit(t *testing.T) {
	h, f := undecidedHarness(t, nil)
	for range hookCallLimit - 1 {
		c := h.claim("x", e1, "stale", false)
		expect[sWelcome](c)
		c.close()
		h.waitState("f", "solo")
	}
	f.failNext(1)
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	until(x, func(sSeedRequest) bool { return true })
	if n := len(f.calls()); n != hookCallLimit {
		t.Fatalf("the check ran %d times, want %d: the retry had no call left", n, hookCallLimit)
	}
}

// A claim that the check could not decide gets its retry also when it joins a wait that another writer started.
func TestUndecidedClaimThatJoinsAnOpenWaitGetsItsRetry(t *testing.T) {
	h, f := restoreHarness(t, func(c *Config) {
		c.RestoreWindow = 50 * time.Millisecond
		c.RestoreRefusedWait = 300 * time.Millisecond
		c.RestoreRetryDelay = 400 * time.Millisecond
		c.RestoreCheckTimeout = 300 * time.Millisecond
	})
	a := h.claim("a", e1, "refused-V0", false)
	if w := expect[sWelcome](a); w.state != 1 || w.epoch != "" {
		t.Fatalf("WELCOME of a %+v, want the refused wait", w)
	}
	f.failNext(1)
	b := h.claim("b", e1, "ok-V1", true)
	expect[sWelcome](b)
	time.Sleep(time.Second)
	in := h.info("f")
	if in.Epoch != e1 {
		t.Fatalf("room %+v, check calls %d: the wait ended before the retry of b (the file seed replaced the claim of b)", in, len(f.calls()))
	}
}

// RestoreSeedTimeout (the wait of the recheck) is shorter than the retry, so the test also needs the extension.
func TestRecheckRetriesAnUndecidedCandidate(t *testing.T) {
	h, f := lossHarness(t, func(c *Config) {
		c.RestoreSeedTimeout = 150 * time.Millisecond
		c.RestoreRetryDelay = 300 * time.Millisecond
		c.RestoreCheckTimeout = 300 * time.Millisecond
	})
	x := h.claim("x", e1, "ok-Vx", false)
	expect[sWelcome](x)
	expect[sSeedRequest](x)
	y := h.claim("y", e1, "ok-Vy", false)
	expect[sWelcome](y)
	before := len(f.calls())
	f.failNext(1)
	x.close()
	sr := until(y, func(sSeedRequest) bool { return true })
	if sr.mode != seedFromRestore {
		t.Fatalf("SEED_REQUEST %+v of y, want a restore seed after the retry", sr)
	}
	if n := len(f.calls()) - before; n != 2 {
		t.Fatalf("the recheck asked %d times, want 2 (one error, one retry)", n)
	}
	if in := h.info("f"); in.Epoch != e1 || in.SeederUserID != "y" {
		t.Fatalf("room %+v, want y as the seeder of E1", in)
	}
}

// Two undecided failures in the recheck: one retry only, then the return wait and a file seed.
func TestRecheckRetriesOneTimeOnly(t *testing.T) {
	h, f := lossHarness(t, func(c *Config) {
		c.RestoreSeedTimeout = 150 * time.Millisecond
		c.RestoreRetryDelay = 200 * time.Millisecond
		c.RestoreCheckTimeout = 200 * time.Millisecond
	})
	x := h.claim("x", e1, "ok-Vx", false)
	expect[sWelcome](x)
	expect[sSeedRequest](x)
	y := h.claim("y", e1, "ok-Vy", false)
	expect[sWelcome](y)
	before := len(f.calls())
	f.failNext(2)
	x.close()
	sr := until(y, func(sSeedRequest) bool { return true })
	if sr.mode != seedFromFile {
		t.Fatalf("SEED_REQUEST %+v of y, want a file seed", sr)
	}
	if n := len(f.calls()) - before; n != 2 {
		t.Fatalf("the recheck asked %d times, want 2", n)
	}
}

// A session that moved the end of the wait at its JOIN gets no retry in the recheck of the same idle cycle,
// because restoreSeederLost keeps waitExtended. This test records the present behaviour.
