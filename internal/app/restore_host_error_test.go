package app_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/wopitest"
)

const hostErrorTuning = `{"emptyRoomTTLMs":100,"restoreRefusedWaitMs":300,"restoreRetryDelayMs":100}`

// The host answers 503 to the first CheckFileInfo after the restart. The room waits, asks again, and restores.
func TestRestoreSucceedsWhenTheHostFailsOnceAfterTheRestart(t *testing.T) {
	r := newRestoreRig(t, func(h *harness) {
		h.window = 300 * time.Millisecond
		h.relayTuning = hostErrorTuning
	})
	r.restart()
	r.host.WOPI().FailNext(wopitest.OpCheckFileInfo, 1, http.StatusServiceUnavailable)

	r.a.join()
	if w := r.a.waitWelcome(); w.State != relaytest.StateWaiting || w.Epoch != "" || w.Restore {
		t.Fatalf("a: WELCOME %+v, want to wait with no epoch: the host failed", w)
	}
	if seed := r.a.restoreSeed(); seed != "full(# host\n|edit-a|edit-b)" {
		t.Fatalf("seed %q, want the full state of a", seed)
	}
	if r.a.epoch != r.epoch || r.a.discards != 0 {
		t.Fatalf("a: epoch %q, drops %d, want the old epoch and no drop", r.a.epoch, r.a.discards)
	}
	r.b.join()
	r.b.waitWelcome()
	r.b.waitSynced()
	if r.b.epoch != r.epoch || r.b.discards != 0 {
		t.Fatalf("b: epoch %q, drops %d, want the old epoch and no drop", r.b.epoch, r.b.discards)
	}
	if n := r.putCount(); n != 0 {
		t.Fatalf("PutFile ran %d times, want 0", n)
	}
}

// The host fails for the claim of a and for its retry. The room does not start a file seed after the
// refused wait (300 ms), and the claim of b restores the epoch while the wait lasts.
func TestHostErrorsAtTheJoinDoNotMakeAFileSeedAtTheRefusedWait(t *testing.T) {
	r := newRestoreRig(t, func(h *harness) {
		h.window = 300 * time.Millisecond
		h.relayTuning = hostErrorTuning
	})
	r.restart()
	r.host.WOPI().FailNext(wopitest.OpCheckFileInfo, 2, http.StatusInternalServerError)

	r.a.join()
	if w := r.a.waitWelcome(); w.State != relaytest.StateWaiting || w.Epoch != "" {
		t.Fatalf("a: WELCOME %+v, want to wait with no epoch", w)
	}
	r.a.quiet(600 * time.Millisecond)

	r.b.join()
	wantRestoreSeeder(t, r.b, r.b.waitWelcome(), r.epoch)
	seed := r.b.restoreSeed()
	r.a.waitSynced()
	wantPlainReplay(t, r.a, r.epoch, seed)
	if r.a.discards != 0 || r.b.discards != 0 {
		t.Fatalf("drops %d and %d, want none", r.a.discards, r.b.discards)
	}
}

// A refusal of the host (a 403) is a refusal: the wait is the refused wait and the room seeds from the file.
func TestHostRefusalAtTheJoinIsNotRetried(t *testing.T) {
	r := newRestoreRig(t, func(h *harness) {
		h.window = 300 * time.Millisecond
		h.relayTuning = hostErrorTuning
	})
	r.restart()
	r.host.WOPI().FailNext(wopitest.OpCheckFileInfo, 1, http.StatusForbidden)

	r.a.join()
	if w := r.a.waitWelcome(); w.State != relaytest.StateWaiting || w.Epoch != "" {
		t.Fatalf("a: WELCOME %+v, want to wait with no epoch", w)
	}
	r.a.fileSeed()
	if r.a.epoch == r.epoch || r.a.epoch == "" {
		t.Fatalf("epoch %q, want a new epoch", r.a.epoch)
	}
}
