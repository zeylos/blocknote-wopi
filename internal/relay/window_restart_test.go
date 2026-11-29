package relay

import (
	"testing"
	"time"
)

func TestRestartRestoreWindowHoldsTheFileSeedAgainAfterTheProcessWindow(t *testing.T) {
	h, _ := restoreHarness(t, func(c *Config) { c.RestoreWindow = time.Minute })
	h.rl.windowFrom.Store(h.rl.now().Add(-time.Hour).UnixNano())
	h.rl.RestartRestoreWindow()
	a := h.connectOpts(joinOpts{token: tok("f", "a", true)}, "a")
	w := expect[sWelcome](a)
	if w.restore || w.state != 1 || w.epoch != "" {
		t.Fatalf("WELCOME %+v, want to wait with no epoch", w)
	}
	a.quiet(100 * time.Millisecond)
}

func TestRoomsOfTheRelayAreListedAndDiscarded(t *testing.T) {
	h, _ := restoreHarness(t, nil)
	a := h.connectOpts(joinOpts{token: tok("f", "a", true)}, "a")
	expect[sWelcome](a)
	if ids := h.rl.RoomIDs(); len(ids) != 1 || ids[0] != "f" {
		t.Fatalf("RoomIDs() = %v, want [f]", ids)
	}
	h.rl.DiscardRoom("f")
	if ids := h.rl.RoomIDs(); len(ids) != 0 {
		t.Fatalf("RoomIDs() after DiscardRoom = %v, want none", ids)
	}
	if _, ok := h.rl.RoomInfo("f"); ok {
		t.Fatal("RoomInfo() finds the discarded room")
	}
}
