package app_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
)

// hostChanges simulates another application that writes the host file.
func (s *stack) hostChanges(content string) {
	s.t.Helper()
	req := httptest.NewRequest(http.MethodPut, "/fakewopi/_file", strings.NewReader(content))
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		s.t.Fatalf("PUT /fakewopi/_file: status %d", rec.Code)
	}
}

func (s *stack) inConflict(sessionToken string) bool {
	s.t.Helper()
	rec := s.do(http.MethodGet, "/api/file/conflict", sessionToken, "")
	var st struct {
		InConflict bool `json:"inConflict"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		s.t.Fatalf("decode conflict state: %v", err)
	}
	return st.InConflict
}

func (s *stack) waitConflict(sessionToken string, want bool) {
	s.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if s.inConflict(sessionToken) == want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	s.t.Fatalf("inConflict did not become %v", want)
}

// joinSeeder joins a user to the room and reads WELCOME and SEED_REQUEST of the seeder.
func (s *stack) joinSeeder(name, sessionToken string) (*relaytest.Conn, relaytest.Welcome) {
	s.t.Helper()
	c := s.dial(name)
	c.Join(sessionToken)
	w := relaytest.Expect[relaytest.Welcome](c)
	relaytest.Expect[relaytest.SeedRequest](c)
	return c, w
}

func (s *stack) finishSeed(c *relaytest.Conn, bytes string) {
	s.t.Helper()
	c.Update([]byte(bytes))
	c.Seeded()
	for synced, syncer := false, false; !synced || !syncer; {
		switch f := c.Next().(type) {
		case relaytest.Synced:
			synced = true
		case relaytest.Role:
			syncer = syncer || f.Syncer
		}
	}
}

// A change of the host file between the load of the seed and the first save is a conflict.
func TestHostChangeBeforeTheFirstSaveEntersConflictAndKeepsTheHostFile(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	before := s.putCount()

	c, w := joinSeederLoad(s, alice)
	s.hostChanges("# changed by another app\n")
	s.finishSeed(c, "seed")
	edit(t, c)
	if code := s.putFile(alice, w.Epoch, "# mine\n"); code != http.StatusNoContent {
		t.Fatalf("PUT: status %d, want 204", code)
	}

	s.waitConflict(alice, true)
	if got := s.hostContent(access); got != "# changed by another app\n" {
		t.Fatalf("the host file holds %q: the first save overwrote the change", got)
	}
	if n := s.putCount(); n != before {
		t.Fatalf("PutFile ran %d times, want %d", n, before)
	}
}

func joinSeederLoad(s *stack, token string) (*relaytest.Conn, relaytest.Welcome) {
	s.t.Helper()
	c, w := s.joinSeeder("alice", token)
	s.getFile(token)
	return c, w
}

func TestNoHostChangeKeepsTheFirstSaveWorking(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")

	c, w := joinSeederLoad(s, alice)
	s.finishSeed(c, "seed")
	edit(t, c)
	if code := s.putFile(alice, w.Epoch, "# mine\n"); code != http.StatusNoContent {
		t.Fatalf("PUT: status %d, want 204", code)
	}
	s.waitHostContent(access, "# mine\n")
	if s.inConflict(alice) {
		t.Fatal("conflict with no change of the host file")
	}
}

// Another writer and a reader load the file after the change. Only the load of the seeder is the base.
func TestLoadsOfOtherClientsDoNotMoveTheBase(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	_, carol := s.launch("carol", time.Hour)
	_, bob := s.launch("bob", time.Hour)
	s.putHost(access, "# host\n")

	c, w := joinSeederLoad(s, alice)
	s.hostChanges("# changed by another app\n")
	if got := s.getFile(carol); got != "# changed by another app\n" {
		t.Fatalf("carol loads %q", got)
	}
	if got := s.getFile(bob); got != "# changed by another app\n" {
		t.Fatalf("bob loads %q", got)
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

// Reload takes the host file, and the new epoch takes a new base version.
func TestReloadAfterABaseConflictTakesANewBase(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")

	c, w := joinSeederLoad(s, alice)
	s.hostChanges("# changed by another app\n")
	s.finishSeed(c, "seed")
	edit(t, c)
	s.putFile(alice, w.Epoch, "# mine\n")
	s.waitConflict(alice, true)

	if rec := s.do(http.MethodPost, "/api/file/conflict/resolve", alice, `{"overwrite":false}`); rec.Code != http.StatusNoContent {
		t.Fatalf("resolve: status %d", rec.Code)
	}
	r := relaytest.Wait(c, func(r relaytest.Reset) bool { return r.State == relaytest.StateWaiting })
	relaytest.Wait[relaytest.SeedRequest](c, nil)
	if got := s.getFile(alice); got != "# changed by another app\n" {
		t.Fatalf("reload loads %q", got)
	}
	s.finishSeed(c, "seed2")
	edit(t, c)
	if code := s.putFile(alice, r.Epoch, "# after reload\n"); code != http.StatusNoContent {
		t.Fatalf("PUT: status %d, want 204", code)
	}
	s.waitHostContent(access, "# after reload\n")
	if s.inConflict(alice) {
		t.Fatal("conflict after the reload")
	}
}

// The choice "keep" writes the document of the room over the changed host file.
func TestKeepAfterABaseConflictOverwritesTheHostFile(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")

	c, w := joinSeederLoad(s, alice)
	s.hostChanges("# changed by another app\n")
	s.finishSeed(c, "seed")
	edit(t, c)
	s.putFile(alice, w.Epoch, "# mine\n")
	s.waitConflict(alice, true)

	if rec := s.do(http.MethodPost, "/api/file/conflict/resolve", alice, `{"overwrite":true}`); rec.Code != http.StatusNoContent {
		t.Fatalf("resolve: status %d", rec.Code)
	}
	s.waitHostContent(access, "# mine\n")
	s.waitConflict(alice, false)
}
