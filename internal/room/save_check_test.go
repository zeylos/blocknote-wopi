package room

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

// saveFirstThenChangeHost saves "doc1", lets the host file change, and queues "doc2" of the same epoch.
// It returns after the pass that finds the document due.
func saveFirstThenChangeHost(t *testing.T) (*Manager, *fakeClient, *fakeClock) {
	t.Helper()
	m, client, clock := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	putEpoch(t, m, "doc1", "e1")
	m.evaluateAll()
	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount after the first save = %d, want 1", got)
	}
	client.hostChanges()
	putEpoch(t, m, "doc2", "e1")
	clock.Advance(idleFlushInterval)
	return m, client, clock
}

func TestAChangeBetweenTwoSavesOfOneEpochEntersConflictAndWritesNothing(t *testing.T) {
	m, client, _ := saveFirstThenChangeHost(t)
	m.evaluateAll()

	if !m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = false, want true: the host file changed after the first save")
	}
	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount = %d, want 1: the second save must not write", got)
	}
	if got := m.ConflictReason(testWopiSrc); got != ReasonHostChanged {
		t.Fatalf("ConflictReason() = %q, want %q", got, ReasonHostChanged)
	}
}

func TestNoChangeGivesOneCheckForEachSave(t *testing.T) {
	m, client, clock := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")

	for save := 1; save <= 3; save++ {
		putEpoch(t, m, fmt.Sprintf("doc %d", save), "e1")
		clock.Advance(idleFlushInterval)
		m.evaluateAll()
		if got := client.putCount(); got != save {
			t.Fatalf("putCount after save %d = %d", save, got)
		}
		if got := client.checkCount(); got != save {
			t.Fatalf("checkCount after save %d = %d, want %d: one CheckFileInfo for each save", save, got, save)
		}
	}
	if m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = true, want false: the host file did not change")
	}
}

func TestACheckThatFailsIsABackOffAndNotAConflict(t *testing.T) {
	failures := map[string]error{
		"503":     errHost503,
		"500":     errHost500,
		"404":     errHost404,
		"timeout": context.DeadlineExceeded,
		"network": errors.New("connection reset by peer"),
	}
	for name, failure := range failures {
		t.Run(name, func(t *testing.T) {
			m, client, clock := baseRoom(t)
			m.NoteHostLoad(testWopiSrc, "e1", "0")
			client.failNext(opCheck, 1, failure)
			putEpoch(t, m, "doc", "e1")

			m.evaluateAll()
			if m.Conflict(testWopiSrc) {
				t.Fatal("Conflict() = true, want false: a failed check is not a conflict")
			}
			if got := client.putCount(); got != 0 {
				t.Fatalf("putCount = %d, want 0", got)
			}

			m.evaluateAll()
			if got := client.checkCount(); got != 1 {
				t.Fatalf("checkCount without time passing = %d, want 1: the save waits for the back-off", got)
			}

			clock.Advance(initialBackoff)
			m.evaluateAll()
			if got := client.putCount(); got != 1 {
				t.Fatalf("putCount after the back-off = %d, want 1", got)
			}
		})
	}
}

func TestACheckThatHangsEndsAtTheCheckTimeout(t *testing.T) {
	m, client, _ := baseRoom(t)
	m.checkTimeout = 20 * time.Millisecond
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	client.mu.Lock()
	client.blockCheck = true
	client.mu.Unlock()
	putEpoch(t, m, "doc", "e1")

	m.evaluateAll()

	if m.Conflict(testWopiSrc) || client.putCount() != 0 {
		t.Fatalf("conflict %v, putCount %d, want a failed save with no write", m.Conflict(testWopiSrc), client.putCount())
	}
	m.mu.Lock()
	failReason := m.rooms[testWopiSrc].failReason
	m.mu.Unlock()
	if failReason != ReasonHostError {
		t.Fatalf("failReason = %q, want %q", failReason, ReasonHostError)
	}
}

func TestKeepChecksTheVersionThatTheUserSawBeforeTheSaveAndEndsAtTheSave(t *testing.T) {
	m, client, clock := saveFirstThenChangeHost(t)
	m.evaluateAll()
	if !m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = false, want true before the resolve")
	}
	checks := client.checkCount()

	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatalf("ResolveConflict(keep) error = %v", err)
	}
	m.evaluateAll()
	if got := client.putCount(); got != 2 {
		t.Fatalf("putCount after keep = %d, want 2", got)
	}
	if got := client.checkCount(); got != checks+1 {
		t.Fatalf("checkCount after keep = %d, want %d: keep checks the version that the user saw", got, checks+1)
	}

	putEpoch(t, m, "doc3", "e1")
	clock.Advance(idleFlushInterval)
	m.evaluateAll()
	if got := client.checkCount(); got != checks+2 {
		t.Fatalf("checkCount at the next save = %d, want %d: the decision ends at the save", got, checks+2)
	}
	if got := client.putCount(); got != 3 {
		t.Fatalf("putCount = %d, want 3", got)
	}
}

func TestKeepStillPassesTheCheckWhenTheFirstSaveAfterItFails(t *testing.T) {
	m, client, clock := saveFirstThenChangeHost(t)
	m.evaluateAll()
	client.failNext(opPut, 1, errHost503)

	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatalf("ResolveConflict(keep) error = %v", err)
	}
	m.evaluateAll()
	clock.Advance(initialBackoff)
	m.evaluateAll()

	if m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = true, want false: the retry after keep finds the version that the user saw")
	}
	if got := client.putCount(); got != 3 {
		t.Fatalf("putCount = %d, want 3 (one save, one failed keep, one retry)", got)
	}
}

func TestKeepThenAnotherHostChangeBeforeTheRetryEntersANewConflict(t *testing.T) {
	m, client, clock := saveFirstThenChangeHost(t)
	m.evaluateAll()
	client.failNext(opPut, 1, errHost503)
	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatalf("ResolveConflict(keep) error = %v", err)
	}
	m.evaluateAll()
	client.hostChanges()
	clock.Advance(initialBackoff)
	m.evaluateAll()

	if !m.Conflict(testWopiSrc) || client.putCount() != 2 {
		t.Fatalf("conflict %v, putCount %d, want a new conflict and no second write", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestARoomWithNoVersionSavesWithNoCheck(t *testing.T) {
	m, client, _ := baseRoom(t)
	putEpoch(t, m, "doc", "e1")

	m.evaluateAll()

	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount = %d, want 1", got)
	}
	if got := client.checkCount(); got != 0 {
		t.Fatalf("checkCount = %d, want 0: the room has nothing to compare", got)
	}
}

func TestANewEpochChecksAgainstItsOwnBaseAfterEarlierSaves(t *testing.T) {
	m, client, clock := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	putEpoch(t, m, "doc1", "e1")
	m.evaluateAll()
	// Another program writes the file. The seeder of e2 loads it and records its version as the base.
	v := client.hostChanges()
	m.NoteHostLoad(testWopiSrc, "e2", v)
	putEpoch(t, m, "doc2", "e2")
	clock.Advance(idleFlushInterval)

	m.evaluateAll()

	if m.Conflict(testWopiSrc) || client.putCount() != 2 {
		t.Fatalf("conflict %v, putCount %d, want no conflict and 2 writes", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestAUserThatCannotWriteGivesNoWriteAccessWithNoLockAndNoPutFile(t *testing.T) {
	m, client, _ := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	m.evaluateAll()
	locks := client.lockCount()
	client.mu.Lock()
	client.cannotWriteInfo["tok-a"] = true
	client.mu.Unlock()
	putEpoch(t, m, "doc", "e1")

	m.evaluateAll()

	if got := client.lockCount(); got != locks {
		t.Fatalf("lockCount = %d, want %d: no Lock after UserCanWrite false", got, locks)
	}
	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount = %d, want 0", got)
	}
	if !m.SaveStalled(testWopiSrc) {
		t.Fatal("SaveStalled() = false, want true at once")
	}
	if got := m.ConflictReason(testWopiSrc); got != ReasonNoWriteAccess {
		t.Fatalf("ConflictReason() = %q, want %q", got, ReasonNoWriteAccess)
	}
}

func TestAnotherTokenSavesWhenTheFirstOneCannotWrite(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	observe(m, testWopiSrc, "f-1", "bob", "tok-b", true, clock.Now().Add(time.Hour))
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	client.mu.Lock()
	client.cannotWriteInfo["tok-a"] = true
	client.mu.Unlock()
	putEpoch(t, m, "doc", "e1")

	m.evaluateAll()

	if got := client.lastPut(); got.token != "tok-b" {
		t.Fatalf("PutFile token = %q, want tok-b", got.token)
	}
}

func TestEachTokenThatAnswersForbiddenToTheCheckGivesAccessLost(t *testing.T) {
	m, client, _ := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	m.evaluateAll()
	client.failNext(opCheck, 1, wopiclient.ErrTokenRejected{})
	putEpoch(t, m, "doc", "e1")

	m.evaluateAll()

	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount = %d, want 0", got)
	}
	if got := m.ConflictReason(testWopiSrc); got != ReasonAccessLost {
		t.Fatalf("ConflictReason() = %q, want %q", got, ReasonAccessLost)
	}
}

func TestARoomWithNoEditMakesNoPutFileAndNoCheck(t *testing.T) {
	m, client, clock := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	m.OnJoin("f-1", "alice", true)

	for range 25 {
		clock.Advance(time.Minute)
		m.evaluateAll()
	}

	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount = %d, want 0: no edit, no write", got)
	}
	if got := client.checkCount(); got != 0 {
		t.Fatalf("checkCount = %d, want 0: only a save or a version in the room makes a check", got)
	}
	if got := client.lockCount(); got != 1 {
		t.Fatalf("lockCount = %d, want 1 (the eager lock)", got)
	}
	if got := client.refreshCount(); got != 2 {
		t.Fatalf("refreshCount = %d, want 2 for 25 minutes (one each 10 minutes)", got)
	}
}
