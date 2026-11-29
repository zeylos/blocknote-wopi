package relay

import (
	"slices"
	"testing"
)

func TestTheLeaveOfADiscardedRoomSendsNoEventAndTheLeaveOfANewRoomDoes(t *testing.T) {
	l := &acceptLog{}
	h := newHarness(t, nil, WithRoomEvents(l))
	old, _ := h.seedRoom("f", "a")
	oldRoom := h.rl.findRoom("f")
	h.rl.DiscardRoom("f")
	fresh, _ := h.seedRoom("f", "b")

	_ = old.ws.CloseNow()
	eventually(t, "the old room has no connection", func() bool {
		oldRoom.mu.Lock()
		defer oldRoom.mu.Unlock()
		return len(oldRoom.conns) == 0
	})
	if got := l.list(); slices.Contains(got, "leave a") {
		t.Fatalf("events %v, want no leave of the discarded room", got)
	}

	_ = fresh.ws.CloseNow()
	eventually(t, "leave of the new room", func() bool { return slices.Contains(l.list(), "leave b") })
}
