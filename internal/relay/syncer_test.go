package relay

import (
	"testing"
)

func TestSyncerElectionAndRoleFrames(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.seedRoom("f", "a")
	if r := a.role(); !r.syncer {
		t.Fatalf("a: %+v", r)
	}
	if in := h.info("f"); in.SyncerUserID != "a" {
		t.Fatalf("syncer %q", in.SyncerUserID)
	}
	r, _, _ := h.joinLive("f", "r", false)
	b, _, _ := h.joinLive("f", "b", true)
	c, _, _ := h.joinLive("f", "c", true)
	// The syncer stays while it is connected, and a reader is never the syncer.
	if in := h.info("f"); in.SyncerUserID != "a" {
		t.Fatalf("syncer %q", in.SyncerUserID)
	}

	a.close()
	if rl := b.role(); !rl.syncer {
		t.Fatalf("b: %+v", rl)
	}
	if in := h.info("f"); in.SyncerUserID != "b" {
		t.Fatalf("syncer %q", in.SyncerUserID)
	}
	b.close()
	if rl := c.role(); !rl.syncer {
		t.Fatalf("c: %+v", rl)
	}
	c.close()
	eventually(t, "no syncer", func() bool { in := h.info("f"); return in.Writers == 0 && in.SyncerUserID == "" })
	_ = r
}

func TestSyncerIsFirstWriterThatReachedSynced(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.seedRoom("f", "a")
	a.role()
	b, _, _ := h.joinLive("f", "b", true)
	// b joined after a. When a leaves, b becomes the syncer.
	a.close()
	if rl := b.role(); !rl.syncer {
		t.Fatalf("b: %+v", rl)
	}
}

func TestReseedClearsSyncerAndElectsAgain(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.seedRoom("f", "a", "x")
	a.role()
	b, _, _ := h.joinLive("f", "b", true)
	h.rl.Reseed("f")
	if rl := a.role(); rl.syncer {
		t.Fatalf("a: %+v", rl)
	}
	_ = b
	if in := h.info("f"); in.SyncerUserID != "" || in.State != "waiting" {
		t.Fatalf("info %+v", in)
	}
}
