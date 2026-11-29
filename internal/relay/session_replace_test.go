package relay

import (
	"testing"
	"time"
)

func sessionTok(file, user, sid string) string {
	return file + ";" + user + ";" + user + ";w;3600000;;" + sid
}

func (h *harness) joinSession(file, user, sid string) (*client, sWelcome) {
	h.t.Helper()
	c := h.connectOpts(joinOpts{token: sessionTok(file, user, sid)}, user)
	w := expect[sWelcome](c)
	c.gen = w.gen
	return c, w
}

func TestSameSessionJoinReplacesTheOldConnectionAndTheSyncer(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.joinSession("f", "a", "s1")
	expect[sSeedRequest](a)
	a.send(encSeeded(a.gen))
	a.replay()
	if r := a.role(); !r.syncer {
		t.Fatalf("a: %+v", r)
	}

	a2, w := h.joinSession("f", "a", "s1")
	if w.state != 2 {
		t.Fatalf("state %d, want live", w.state)
	}
	a.wantClose(statusReplaced)
	a2.replay()
	if r := a2.role(); !r.syncer {
		t.Fatalf("a2: %+v", r)
	}
	if in := h.info("f"); in.Conns != 1 || in.SyncerUserID != "a" {
		t.Fatalf("info %+v", in)
	}
}

func TestSameSessionJoinMovesTheSyncerRoleToAnotherClientAndClearsPresence(t *testing.T) {
	h := newHarness(t, nil)
	s, _ := h.joinSession("g", "a", "s1")
	expect[sSeedRequest](s)
	s.send(encSeeded(s.gen))
	s.replay()
	s.role()
	w, _, _ := h.joinLive("g", "w", true)
	s.sendAwareness(awarenessEntry{id: 100, clock: 1, state: []byte(`{"n":"a"}`)})
	w.awareness()

	s2, _ := h.joinSession("g", "a", "s1")
	s.wantClose(statusReplaced)
	gotRole, gotRemoval := false, false
	for !gotRole || !gotRemoval {
		switch f := w.next().(type) {
		case sRole:
			if !f.syncer {
				t.Fatalf("w: %+v", f)
			}
			gotRole = true
		case sAwareness:
			for _, e := range f.entries {
				if e.id == 100 && string(e.state) == "null" {
					gotRemoval = true
				}
			}
		case sAck, sEntry:
		default:
			t.Fatalf("w: unexpected %T", f)
		}
	}
	s2.replay()
	if in := h.info("g"); in.Conns != 2 || in.SyncerUserID != "w" {
		t.Fatalf("info %+v", in)
	}
}

func TestJoinWithAnotherSessionKeepsBothConnections(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.joinSession("f", "a", "s1")
	expect[sSeedRequest](a)
	a.send(encSeeded(a.gen))
	a.replay()
	a.role()
	b, _ := h.joinSession("f", "a", "s2")
	b.replay()
	a.quiet(100 * time.Millisecond)
	if in := h.info("f"); in.Conns != 2 {
		t.Fatalf("info %+v", in)
	}
}
