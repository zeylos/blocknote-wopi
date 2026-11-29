package relay

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestLostRestoreSeederWithNoCandidateWaitsOnlyTheRefusedWait(t *testing.T) {
	const seedTimeout = 1500 * time.Millisecond
	h, _ := restoreHarness(t, func(c *Config) {
		c.SeedTimeout = seedTimeout
		c.RestoreRefusedWait = 100 * time.Millisecond
	})
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	expect[sSeedRequest](x)
	b := h.connect("f", "b", true)
	expect[sWelcome](b)
	start := time.Now()
	x.close()
	until(b, func(sSeedRequest) bool { return true })
	if waited := time.Since(start); waited > 500*time.Millisecond {
		t.Fatalf("b waited %v for its file seed, want the refused wait (SeedTimeout %v)", waited, seedTimeout)
	}
}

func TestLostRestoreSeederWhoseCandidatesAreRefusedWaitsOnlyTheRefusedWait(t *testing.T) {
	const seedTimeout = 1500 * time.Millisecond
	h, _ := restoreHarness(t, func(c *Config) {
		c.SeedTimeout = seedTimeout
		c.RestoreRefusedWait = 100 * time.Millisecond
	})
	x := h.claim("x", e1, "ok-V1", false)
	expect[sWelcome](x)
	expect[sSeedRequest](x)
	y := h.claim("y", e1, "stale", false)
	expect[sWelcome](y)
	start := time.Now()
	x.close()
	until(y, func(sSeedRequest) bool { return true })
	if waited := time.Since(start); waited > 500*time.Millisecond {
		t.Fatalf("y waited %v for its file seed, want the refused wait (SeedTimeout %v)", waited, seedTimeout)
	}
}

func TestConcurrentClaimsAndLostSeedersEndWaiting(t *testing.T) {
	for round := 0; round < 20; round++ {
		h, _ := restoreHarness(t, func(c *Config) { c.SeedTimeout = 300 * time.Millisecond })
		var wg sync.WaitGroup
		clients := make([]*client, 8)
		for i := range clients {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				v := "ok-V"
				if i%2 == 1 {
					v = "stale"
				}
				clients[i] = h.claim(fmt.Sprintf("u%d", i), e1, v, i%3 == 0)
			}(i)
		}
		wg.Wait()
		eventually(t, "a seeder", func() bool { return h.info("f").SeederUserID != "" })
		id := h.info("f").SeederUserID
		var seeder *client
		for _, c := range clients {
			if c.user == id {
				seeder = c
			}
		}
		seeder.close()
		eventually(t, "a new seeder or a live room", func() bool {
			in := h.info("f")
			return in.SeederUserID != "" && in.SeederUserID != id || in.State == "live"
		})
		if in := h.info("f"); in.State != "waiting" || in.Epoch == "" {
			t.Fatalf("round %d: room %+v", round, in)
		}
		for _, c := range clients {
			if c != seeder {
				c.close()
			}
		}
	}
}

func TestClaimWithAnEpochOfAnotherFormIsNoClaim(t *testing.T) {
	h, f := restoreHarness(t, nil)
	for _, bad := range []string{
		"0123456789abcdef0123456789abcdef&full=1",
		"0123456789ABCDEF0123456789ABCDEF",
		"0123456789abcdef",
		"zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
	} {
		x := h.claim("x", bad, "ok-V1", true)
		w := expect[sWelcome](x)
		if w.restore || w.epoch == bad {
			t.Fatalf("epoch %q: WELCOME %+v, want a page with no claim", bad, w)
		}
		x.close()
		h.waitState("f", "solo")
	}
	if n := len(f.calls()); n != 0 {
		t.Fatalf("the check ran %d times for a claim of a bad epoch, want none", n)
	}
}

func TestRestoreWindowStartsAtTheFirstRequest(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) { c.RestoreWindow = 300 * time.Millisecond })
	time.Sleep(400 * time.Millisecond)
	a := h.connectOpts(joinOpts{token: tok("f", "a", true)}, "a")
	w := expect[sWelcome](a)
	if w.restore || w.state != 1 || w.epoch != "" {
		t.Fatalf("WELCOME %+v, want to wait with no epoch: the window counts from the first request", w)
	}
	until(a, func(sSeedRequest) bool { return true })
}

func TestNoteRequestStartsTheWindowOnlyOnce(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) { c.RestoreWindow = 300 * time.Millisecond })
	h.rl.NoteRequest()
	time.Sleep(400 * time.Millisecond)
	h.rl.NoteRequest()
	a := h.connectOpts(joinOpts{token: tok("f", "a", true)}, "a")
	w := expect[sWelcome](a)
	if w.restore || w.state != 1 || w.epoch == "" {
		t.Fatalf("WELCOME %+v, want a file seed at once: the window ended", w)
	}
}

func TestRetainedSeedBaseSendsTheEventWithSavedFalse(t *testing.T) {
	h := newHarness(t, nil)
	c, w := h.join("f", "a", true)
	expect[sSeedRequest](c)
	h.rl.NoteRetainedBase("f", w.epoch, "V1")
	c.update([]byte("seed 1"))
	c.update([]byte("seed 2"))
	c.send(encSeeded(c.gen))
	_, hv := c.framesToHostVersion()
	if hv != (HostVersion{Version: "V1", Epoch: w.epoch, Instance: w.instance, CoverPos: 2, Saved: false}) {
		t.Fatalf("event %+v", hv)
	}
}

func TestRetainedSeedBaseWithNoVersionSendsNoEvent(t *testing.T) {
	h := newHarness(t, nil)
	c, w := h.join("f", "a", true)
	expect[sSeedRequest](c)
	h.rl.NoteRetainedBase("f", w.epoch, "V1")
	h.rl.NoteRetainedBase("f", w.epoch, "")
	c.update([]byte("seed"))
	c.send(encSeeded(c.gen))
	c.untilRole()
	c.quiet(100 * time.Millisecond)
	if _, ok := h.rl.LastHostVersion("f"); ok {
		t.Fatal("the room holds an event")
	}
}
