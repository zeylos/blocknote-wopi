package app_test

import (
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
)

func (s *stack) putAt(sessionToken, epoch string, pos uint64, body string) int {
	s.t.Helper()
	return s.do(http.MethodPut, "/api/file?epoch="+epoch+"&pos="+strconv.FormatUint(pos, 10)+"&n=1", sessionToken, body).Code
}

// A push with a lower position than the stored file does not reach the host. The relay tells the clients.
func TestOlderPushDoesNotReplaceTheStoredFile(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	c, w := joinSeederLoad(s, alice)
	s.finishSeed(c, "seed")
	edit(t, c)

	if code := s.putAt(alice, w.Epoch, 2, "# newer\n"); code != http.StatusNoContent {
		t.Fatalf("PUT at 2: status %d, want 204", code)
	}
	st := relaytest.Wait[relaytest.Stored](c, nil)
	if st.Pos != 2 || st.Gen != c.Gen {
		t.Fatalf("STORED %+v, want position 2 of gen %d", st, c.Gen)
	}
	s.waitHostContent(access, "# newer\n")

	if code := s.putAt(alice, w.Epoch, 1, "# older\n"); code != http.StatusOK {
		t.Fatalf("PUT at 1: status %d, want 200", code)
	}
	if doc, _ := s.rooms.GetDocument(s.wopiSrc); string(doc) != "# newer\n" {
		t.Fatalf("the room holds %q after an older push", doc)
	}
	if code := s.putAt(alice, w.Epoch, 2, "# same position\n"); code != http.StatusNoContent {
		t.Fatalf("PUT at 2 again: status %d, want 204", code)
	}
	if doc, _ := s.rooms.GetDocument(s.wopiSrc); string(doc) != "# same position\n" {
		t.Fatalf("the room holds %q after a push at the same position", doc)
	}

	late := s.dial("late")
	late.Join(alice)
	if got := relaytest.Expect[relaytest.Welcome](late); got.Stored != 2 {
		t.Fatalf("WELCOME %+v, want stored 2", got)
	}
}

func TestPushWithNoPositionIsRefused(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	c, w := joinSeederLoad(s, alice)
	s.finishSeed(c, "seed")
	edit(t, c)
	for _, query := range []string{"", "&n=1", "&pos=1"} {
		if rec := s.do(http.MethodPut, "/api/file?epoch="+w.Epoch+query, alice, "# x\n"); rec.Code != http.StatusBadRequest {
			t.Fatalf("query %q: status %d, want 400", query, rec.Code)
		}
	}
}

// Two pages of one user are two sessions. The late host load of the second page is not the load of the seeder.
func TestHostLoadOfAnotherSessionOfTheSameUserDoesNotMoveTheBase(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	_, alice2 := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")

	c, w := joinSeederLoad(s, alice)
	s.hostChanges("# changed by another app\n")
	if got := s.getFile(alice2); got != "# changed by another app\n" {
		t.Fatalf("the second page loads %q", got)
	}
	s.finishSeed(c, "seed")
	edit(t, c)
	if code := s.putFile(alice, w.Epoch, "# mine\n"); code != http.StatusNoContent {
		t.Fatalf("PUT: status %d, want 204", code)
	}

	s.waitConflict(alice, true)
	if got := s.hostContent(access); got != "# changed by another app\n" {
		t.Fatalf("the host file holds %q", got)
	}
}

func (s *stack) putWith(sessionToken, epoch string, pos, n uint64, extra, body string) int {
	s.t.Helper()
	target := "/api/file?epoch=" + epoch + "&pos=" + strconv.FormatUint(pos, 10) + "&n=" + strconv.FormatUint(n, 10) + extra
	return s.do(http.MethodPut, target, sessionToken, body).Code
}

func TestEqualPositionPushWithALowerCounterDoesNotReplaceTheStoredFile(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	c, w := joinSeederLoad(s, alice)
	s.finishSeed(c, "seed")
	edit(t, c)

	if code := s.putWith(alice, w.Epoch, 2, 2, "&exit=1", "# unload push\n"); code != http.StatusNoContent {
		t.Fatalf("PUT n=2: status %d, want 204", code)
	}
	if code := s.putWith(alice, w.Epoch, 2, 1, "", "# push in flight\n"); code != http.StatusOK {
		t.Fatalf("PUT n=1: status %d, want 200", code)
	}
	s.waitHostContent(access, "# unload push\n")
}

// The page closes with an exit push before its first UPDATE reaches the server. The edit is not lost.
func TestExitPushBeforeTheFirstUpdateReachesTheHost(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	c, w := joinSeederLoad(s, alice)
	s.finishSeed(c, "seed")

	if code := s.putWith(alice, w.Epoch, 1, 1, "&exit=1", "# host\nedit\n"); code != http.StatusAccepted {
		t.Fatalf("exit push: status %d, want 202", code)
	}
	if doc, ok := s.rooms.GetDocument(s.wopiSrc); ok {
		t.Fatalf("the room holds %q before an edit", doc)
	}
	c.Update([]byte("edit"))
	st := relaytest.Wait[relaytest.Stored](c, nil)
	if st.Pos != 2 {
		t.Fatalf("STORED %+v, want position 2", st)
	}
	s.waitHostContent(access, "# host\nedit\n")
}
