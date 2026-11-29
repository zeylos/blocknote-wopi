package relay

import (
	"testing"
	"time"
)

// pushedFile is a stand-in for the room store: it holds the last stored body.
type pushedFile struct {
	body  string
	calls int
}

func (p *pushedFile) later(body string) StoreFunc {
	return func(uint64, string) bool { p.body = body; p.calls++; return true }
}

func (h *harness) pushAs(epoch string, pos uint64, session string, n uint64, body string, into *string) PushResult {
	return h.rl.Push("f", Push{Epoch: epoch, Pos: pos, Session: session, N: n}, func(uint64, string) bool { *into = body; return true })
}

func TestEqualPositionOlderPushOfTheSameSessionKeepsTheNewerFile(t *testing.T) {
	h, _, w := editedRoom(t)
	var file string
	h.pushAs(w.epoch, 2, "s1", 2, "unload push: holds the last edit", &file)
	if got := h.pushAs(w.epoch, 2, "s1", 1, "push in flight: older", &file); got != PushOlder {
		t.Fatalf("older push = %v, want PushOlder", got)
	}
	if file != "unload push: holds the last edit" {
		t.Fatalf("file %q, the older push replaced the newer one", file)
	}
}

func TestEqualPositionPushReplacesTheFileInTheOtherCases(t *testing.T) {
	tests := []struct {
		name    string
		session string
		n       uint64
	}{
		{"higher counter of the same session", "s1", 3},
		{"same counter of the same session", "s1", 2},
		{"lower counter of another session", "s2", 1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h, _, w := editedRoom(t)
			var file string
			h.pushAs(w.epoch, 2, "s1", 2, "first", &file)
			if got := h.pushAs(w.epoch, 2, tt.session, tt.n, "second", &file); got != PushStored || file != "second" {
				t.Fatalf("push = %v, file %q, want the replacement", got, file)
			}
		})
	}
}

func TestEqualPositionCounterRuleNeedsTheSameSessionNotAnEmptyOne(t *testing.T) {
	h, _, w := editedRoom(t)
	var file string
	h.pushAs(w.epoch, 2, "", 5, "first", &file)
	if got := h.pushAs(w.epoch, 2, "", 1, "second", &file); got != PushStored {
		t.Fatalf("push with no session = %v, want PushStored", got)
	}
}

func TestEqualPositionCounterRuleDoesNotLowerThePosition(t *testing.T) {
	h, a, w := editedRoom(t)
	a.update([]byte("more"))
	a.ackAll(3)
	var file string
	h.pushAs(w.epoch, 2, "s1", 5, "at 2", &file)
	if got := h.pushAs(w.epoch, 3, "s1", 1, "at 3", &file); got != PushStored || file != "at 3" {
		t.Fatalf("higher position with a lower counter = %v, file %q", got, file)
	}
}

// sessionRoom returns a live room "f" whose seeder and syncer is the session s1.
func sessionRoom(t *testing.T) (*harness, *client, sWelcome) {
	t.Helper()
	h := newHarness(t, nil)
	a, w := h.joinSession("f", "a", "s1")
	expect[sSeedRequest](a)
	a.update([]byte("seed"))
	a.send(encSeeded(a.gen))
	a.replay()
	a.role()
	return h, a, w
}

func (h *harness) exitPush(epoch, session string, n uint64, later StoreFunc) PushResult {
	return h.rl.Push("f", Push{Epoch: epoch, Pos: 1, Session: session, N: n, Exit: true, Later: later},
		func(uint64, string) bool { panic("the room has no edit, so the store must not run") })
}

func TestExitPushBeforeTheFirstEditIsStoredAfterTheUpdateOfTheSameSession(t *testing.T) {
	h, a, w := sessionRoom(t)
	var p pushedFile
	if got := h.exitPush(w.epoch, "s1", 4, p.later("doc with edit U")); got != PushUnedited {
		t.Fatalf("exit push = %v, want PushUnedited", got)
	}
	if p.calls != 0 {
		t.Fatal("the candidate ran before an edit")
	}
	a.update([]byte("U"))
	if st := a.stored(); st.pos != 2 {
		t.Fatalf("STORED pos %d, want 2", st.pos)
	}
	if p.calls != 1 || p.body != "doc with edit U" {
		t.Fatalf("store calls %d, body %q", p.calls, p.body)
	}
	if in := h.info("f"); in.Stored != 2 || !in.Edited {
		t.Fatalf("info %+v", in)
	}
}

func TestExitCandidateTellsAllConnectionsAndTakesTheCounter(t *testing.T) {
	h, a, w := sessionRoom(t)
	reader, _, _ := h.joinLive("f", "r", false)
	var p pushedFile
	h.exitPush(w.epoch, "s1", 4, p.later("late"))
	a.update([]byte("U"))
	if st := reader.stored(); st.pos != 2 {
		t.Fatalf("reader STORED pos %d, want 2", st.pos)
	}
	var file string
	if got := h.pushAs(w.epoch, 2, "s1", 3, "older request", &file); got != PushOlder {
		t.Fatalf("a request with a lower counter at the stored position = %v, want PushOlder", got)
	}
}

func TestExitCandidateIsDroppedByTheUpdateOfAnotherSession(t *testing.T) {
	h, a, w := sessionRoom(t)
	b, _ := h.joinSession("f", "b", "s2")
	b.replay()
	var p pushedFile
	h.exitPush(w.epoch, "s1", 4, p.later("doc of s1"))
	b.update([]byte("B"))
	b.ackAll(1)
	a.update([]byte("U"))
	a.ack()
	if p.calls != 0 {
		t.Fatal("the candidate ran after an update of another session")
	}
	if in := h.info("f"); in.Stored != 0 || !in.Edited {
		t.Fatalf("info %+v, want edited and nothing stored", in)
	}
}

func TestExitCandidateNeverStoresAnUneditedRoom(t *testing.T) {
	h, a, w := sessionRoom(t)
	var p pushedFile
	h.exitPush(w.epoch, "s1", 4, p.later("no edit"))
	a.send(encAwarenessFrame(awarenessData(awarenessEntry{id: 100, clock: 1, state: []byte(`{}`)})))
	a.quiet(150 * time.Millisecond)
	if p.calls != 0 || h.info("f").Stored != 0 || h.info("f").Edited {
		t.Fatalf("calls %d, info %+v", p.calls, h.info("f"))
	}
}

func TestOnlyAnExitPushWithASessionLeavesACandidate(t *testing.T) {
	h, a, w := sessionRoom(t)
	var p pushedFile
	noExit := func(session string, exit bool) {
		h.rl.Push("f", Push{Epoch: w.epoch, Pos: 1, Session: session, N: 1, Exit: exit, Later: p.later("x")},
			func(uint64, string) bool { panic("must not run") })
	}
	noExit("s1", false)
	noExit("", true)
	a.update([]byte("U"))
	a.ackAll(2)
	if p.calls != 0 {
		t.Fatal("a push that is not an exit push with a session left a candidate")
	}
}

func TestLaterExitPushReplacesTheCandidate(t *testing.T) {
	h, a, w := sessionRoom(t)
	var p pushedFile
	h.exitPush(w.epoch, "s1", 4, p.later("first"))
	h.exitPush(w.epoch, "s1", 5, p.later("second"))
	a.update([]byte("U"))
	a.stored()
	if p.calls != 1 || p.body != "second" {
		t.Fatalf("calls %d, body %q, want the second body only", p.calls, p.body)
	}
}

func TestExitCandidateIsDroppedAtAReseed(t *testing.T) {
	h, a, w := sessionRoom(t)
	var p pushedFile
	h.exitPush(w.epoch, "s1", 4, p.later("old history"))
	if !h.rl.ReseedWith("f", nil) {
		t.Fatal("no reseed")
	}
	for f := a.next(); ; f = a.next() {
		if sr, ok := f.(sSeedRequest); ok {
			a.gen = sr.gen
			break
		}
	}
	a.update([]byte("seed 2"))
	a.send(encSeeded(a.gen))
	eventually(t, "live again", func() bool { return h.info("f").State == "live" })
	a.update([]byte("U"))
	eventually(t, "edited", func() bool { return h.info("f").Edited })
	if p.calls != 0 {
		t.Fatal("the candidate of the old history ran")
	}
}

func TestExitCandidateIsDroppedWhenTheStoreFails(t *testing.T) {
	h, a, w := sessionRoom(t)
	calls := 0
	h.exitPush(w.epoch, "s1", 4, func(uint64, string) bool { calls++; return false })
	a.update([]byte("U"))
	a.ackAll(2)
	a.update([]byte("V"))
	a.ackAll(3)
	if calls != 1 {
		t.Fatalf("calls %d, want 1", calls)
	}
	if in := h.info("f"); in.Stored != 0 {
		t.Fatalf("stored %d after a failed store", in.Stored)
	}
}
