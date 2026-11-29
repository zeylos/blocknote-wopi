package app_test

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

func (s *stack) conflictReason(sessionToken string) string {
	s.t.Helper()
	rec := s.do(http.MethodGet, "/api/file/conflict", sessionToken, "")
	var st struct {
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		s.t.Fatalf("decode conflict state: %v", err)
	}
	return st.Reason
}

// The check before each save finds a change of the host file after the first save of the epoch.
func TestAChangeBetweenTwoSavesGivesAConflictWithTheReasonHostChanged(t *testing.T) {
	t.Setenv("BLOCKNOTE_WOPI_FAKE_SAVE", `{"saveIntervalMs":50,"idleFlushMs":50,"closeGraceMs":50,"pollMs":20}`)
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	c, w := joinSeederLoad(s, alice)
	s.finishSeed(c, "seed")
	edit(t, c)
	if code := s.putAt(alice, w.Epoch, 2, "# one\n"); code != http.StatusNoContent {
		t.Fatalf("first PUT: status %d, want 204", code)
	}
	s.waitHostContent(access, "# one\n")
	if got := s.conflictReason(alice); got != "" {
		t.Fatalf("reason = %q before the change, want empty", got)
	}

	s.hostChanges("# changed by another app\n")
	edit(t, c)
	if code := s.putAt(alice, w.Epoch, 3, "# two\n"); code != http.StatusNoContent {
		t.Fatalf("second PUT: status %d, want 204", code)
	}

	s.waitConflict(alice, true)
	if got := s.conflictReason(alice); got != "host-changed" {
		t.Fatalf("reason = %q, want host-changed", got)
	}
	if got := s.hostContent(access); got != "# changed by another app\n" {
		t.Fatalf("the host file holds %q: the second save overwrote the change", got)
	}
}
