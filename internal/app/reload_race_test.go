package app_test

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/app"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
)

// conflictRoom runs the launch and the seed, plants a foreign lock on the host
// file, and returns when the room is in a conflict with a retained document.
func (s *stack) conflictRoom() (c *relaytest.Conn, epoch, alice, access string) {
	s.t.Helper()
	access, alice = s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")

	lock := httptest.NewRequest(http.MethodPost, "/fakewopi/files/f-local?access_token="+access, nil)
	lock.Header.Set("X-WOPI-Override", "LOCK")
	lock.Header.Set("X-WOPI-Lock", "some-other-editor-lock")
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, lock)
	if rec.Code != http.StatusOK {
		s.t.Fatalf("plant a foreign lock: status %d", rec.Code)
	}

	c, epoch, early := s.seedEvents("alice", alice)
	early = append(early, edit(s.t, c)...)
	if code := s.putFile(alice, epoch, "# mine\n"); code != http.StatusNoContent {
		s.t.Fatalf("PUT /api/file: status %d, want 204", code)
	}
	inConflict := false
	for _, e := range early {
		inConflict = inConflict || e.Name == "conflict-state" && e.Payload == `{"inConflict":true,"saveStalled":false,"reason":"foreign-lock"}`
	}
	if !inConflict {
		relaytest.Wait(c, func(e relaytest.Event) bool {
			return e.Name == "conflict-state" && e.Payload == `{"inConflict":true,"saveStalled":false,"reason":"foreign-lock"}`
		})
	}
	return c, epoch, alice, access
}

// reload resolves the conflict with overwrite=false and waits for the new seed.
func (s *stack) reload(c *relaytest.Conn, alice, oldEpoch string) {
	s.t.Helper()
	if rec := s.do(http.MethodPost, "/api/file/conflict/resolve", alice, `{"overwrite":false}`); rec.Code != http.StatusNoContent {
		s.t.Fatalf("resolve: status %d", rec.Code)
	}
	r := relaytest.Wait(c, func(r relaytest.Reset) bool { return r.State == relaytest.StateWaiting })
	if r.Epoch == "" || r.Epoch == oldEpoch {
		s.t.Fatalf("RESET epoch %q, want a new epoch (old %q)", r.Epoch, oldEpoch)
	}
	relaytest.Wait[relaytest.SeedRequest](c, nil)
}

// A PUT of the old epoch can reach the room Manager after it dropped the
// document and before the relay reseeds. The Manager must refuse it, and the
// save loop must not write it to the host.
func TestStalePutBetweenDropAndReseedNeverReachesTheHost(t *testing.T) {
	s := newStack(t)
	c, epoch, alice, access := s.conflictRoom()

	var stalePut int
	app.SetBeforeReseedHook(t, func(string) {
		stalePut = s.putFile(alice, epoch, "# stale\n")
		if stalePut == http.StatusNoContent {
			// The save loop would write the stale bytes now. Wait for them, so
			// that the assertions below fail on a defect and not by chance.
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) && s.hostContent(access) != "# stale\n" {
				time.Sleep(5 * time.Millisecond)
			}
		}
	})
	s.reload(c, alice, epoch)

	if stalePut != http.StatusConflict {
		t.Fatalf("the stale PUT in the window got status %d, want 409", stalePut)
	}
	if got := s.hostContent(access); got != "# host\n" {
		t.Fatalf("the host file holds %q, want the host content", got)
	}
	if doc, ok := s.rooms.GetDocument(s.wopiSrc); ok {
		t.Fatalf("the room Manager still holds %q after the reload; the next seeder would load it", doc)
	}
	if got := s.getFile(alice); got != "# host\n" {
		t.Fatalf("GET /api/file after the reload = %q, want the host bytes", got)
	}
	if code := s.putFile(alice, epoch, "# stale again\n"); code != http.StatusConflict {
		t.Fatalf("a PUT of the old epoch after the reseed: status %d, want 409", code)
	}
}

// Many PUTs of the old epoch run while the room reloads. Whatever the order, no
// stale document stays in the room Manager and none reaches the host.
func TestStalePutsDuringReloadNeverSurvive(t *testing.T) {
	for round := 0; round < 5; round++ {
		s := newStack(t)
		c, epoch, alice, access := s.conflictRoom()

		stop := make(chan struct{})
		var wg sync.WaitGroup
		for i := 0; i < 8; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-stop:
						return
					default:
						s.putFile(alice, epoch, "# stale\n")
					}
				}
			}()
		}
		s.reload(c, alice, epoch)
		close(stop)
		wg.Wait()

		if doc, ok := s.rooms.GetDocument(s.wopiSrc); ok {
			t.Fatalf("round %d: the room Manager holds %q after the reload", round, doc)
		}
		if got := s.hostContent(access); got != "# host\n" {
			t.Fatalf("round %d: the host file holds %q, want the host content", round, got)
		}
	}
}
