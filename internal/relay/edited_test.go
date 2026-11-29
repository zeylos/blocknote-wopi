package relay

import (
	"strings"
	"testing"
)

func noFn(t *testing.T) StoreFunc {
	return func(uint64, string) bool { t.Error("fn ran"); return false }
}

// The seed is not an edit, whatever its size.
func TestIfEdited_SeedIsNotAnEdit(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed 1", "seed 2", "seed 3")
	a.role()
	if got := h.rl.IfEdited("f", w.epoch, 0, noFn(t)); got != PushUnedited {
		t.Fatalf("IfEdited after a seed with 3 updates = %v, want PushUnedited", got)
	}
	if h.info("f").Edited {
		t.Fatal("RoomInfo.Edited is true after the seed")
	}
}

func TestIfEdited_AnUpdateAfterTheSeedIsAnEdit(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	a.update([]byte("edit"))
	a.ackAll(2)
	ran := false
	if got := h.rl.IfEdited("f", w.epoch, 0, func(uint64, string) bool { ran = true; return true }); got != PushStored || !ran {
		t.Fatalf("IfEdited after an edit = %v (ran %v), want PushStored", got, ran)
	}
}

func TestIfEdited_AnEditOfAnotherWriterCounts(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	b, _, _ := h.joinLive("f", "b", true)
	b.update([]byte("edit"))
	b.ackAll(1)
	if got := h.rl.IfEdited("f", w.epoch, 0, func(uint64, string) bool { return true }); got != PushStored {
		t.Fatalf("IfEdited = %v, want PushStored", got)
	}
}

func TestIfEdited_StaleAnswersBeforeUnedited(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	if got := h.rl.IfEdited("f", strings.Repeat("0", 32), 0, noFn(t)); got != PushStale {
		t.Fatalf("other epoch = %v, want PushStale", got)
	}
	if got := h.rl.IfEdited("f", "", 0, noFn(t)); got != PushStale {
		t.Fatalf("empty epoch = %v, want PushStale", got)
	}
	if got := h.rl.IfEdited("missing", w.epoch, 0, noFn(t)); got != PushStale {
		t.Fatalf("missing room = %v, want PushStale", got)
	}
}

// The flag belongs to one history. A reseed gives the new history no edit.
func TestIfEdited_ReseedClearsTheFlag(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	a.update([]byte("edit"))
	a.ackAll(2)
	if got := h.rl.IfEdited("f", w.epoch, 0, func(uint64, string) bool { return true }); got != PushStored {
		t.Fatalf("before the reseed = %v", got)
	}
	if !h.rl.ReseedWith("f", nil) {
		t.Fatal("no reseed")
	}
	if h.info("f").Edited {
		t.Fatal("RoomInfo.Edited is true after the reseed")
	}
	a.send(encSeeded(a.gen)) // a stale SEEDED must not end the new seed
	for f := a.next(); ; f = a.next() {
		if sr, ok := f.(sSeedRequest); ok {
			a.gen = sr.gen
			break
		}
	}
	a.update([]byte("seed 2"))
	a.send(encSeeded(a.gen))
	eventually(t, "live again", func() bool { return h.info("f").State == "live" })
	epoch := h.info("f").Epoch
	if got := h.rl.IfEdited("f", epoch, 0, noFn(t)); got != PushUnedited {
		t.Fatalf("after the second seed = %v, want PushUnedited", got)
	}
	if got := h.rl.IfEdited("f", w.epoch, 0, noFn(t)); got != PushStale {
		t.Fatalf("old epoch = %v, want PushStale", got)
	}
}

// A reader cannot edit: its UPDATE is dropped, so the flag stays false.
func TestIfEdited_ReaderUpdateIsNotAnEdit(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	r, _, _ := h.joinLive("f", "r", false)
	r.update([]byte("illegal"))
	r.send(encPing(9))
	for {
		if p, ok := r.next().(sPong); ok && p.nonce == 9 {
			break
		}
	}
	if got := h.rl.IfEdited("f", w.epoch, 0, noFn(t)); got != PushUnedited {
		t.Fatalf("IfEdited = %v, want PushUnedited", got)
	}
}

// An update with an old gen is dropped and does not count.
func TestIfEdited_DroppedStaleGenUpdateIsNotAnEdit(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	a.seq++
	a.send(encUpdate(a.gen-1, a.seq, []byte("old gen")))
	// The relay handles the frames of one connection in order, so the PONG proves that it dropped the update.
	a.send(encPing(7))
	for {
		if p, ok := a.next().(sPong); ok && p.nonce == 7 {
			break
		}
	}
	if got := h.rl.IfEdited("f", w.epoch, 0, noFn(t)); got != PushUnedited {
		t.Fatalf("IfEdited = %v, want PushUnedited", got)
	}
}
