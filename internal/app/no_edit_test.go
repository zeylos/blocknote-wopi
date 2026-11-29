package app_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

func (s *stack) putCount() int {
	s.t.Helper()
	rec := s.do(http.MethodGet, "/fakewopi/_state", "", "")
	var st struct {
		PutCount int `json:"putCount"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		s.t.Fatalf("decode /fakewopi/_state: %v", err)
	}
	return st.PutCount
}

// A user that only opens a file must not change its bytes on the host.
func TestNoEditNoWrite(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	before := s.putCount()

	_, epoch := s.seed("alice", alice)

	if code := s.putFile(alice, epoch, "# rewritten by the codec\n"); code != http.StatusAccepted {
		t.Fatalf("PUT of an unedited room: status %d, want 202", code)
	}
	if got := s.getFile(alice); got != "# host\n" {
		t.Fatalf("GET /api/file = %q: the room kept bytes that nobody edited", got)
	}

	// The save loop, the close path, and the shutdown flush must not write either.
	if err := s.rooms.Shutdown(context.Background()); err != nil {
		t.Fatalf("Shutdown error = %v", err)
	}
	if got := s.hostContent(access); got != "# host\n" {
		t.Fatalf("the host file holds %q, want the original bytes", got)
	}
	if n := s.putCount(); n != before {
		t.Fatalf("PutFile ran %d times, want %d", n, before)
	}
}

func TestEditThenWriteStoresTheBytes(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")
	before := s.putCount()

	c, epoch := s.seed("alice", alice)
	if code := s.putFile(alice, epoch, "# early push\n"); code != http.StatusAccepted {
		t.Fatalf("PUT before the edit: status %d, want 202", code)
	}
	edit(t, c)
	if code := s.putFile(alice, epoch, "# edited\n"); code != http.StatusNoContent {
		t.Fatalf("PUT after the edit: status %d, want 204", code)
	}
	s.waitHostContent(access, "# edited\n")
	if n := s.putCount(); n != before+1 {
		t.Fatalf("PutFile ran %d times, want %d", n, before+1)
	}
}
