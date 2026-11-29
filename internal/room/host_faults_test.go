package room

import (
	"net/http"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/hostadapter"
	"github.com/zeylos/blocknote-wopi/internal/wopitest"
)

// savedRoom is a room on the fake host that saved one document. The host file has the version that the room wrote.
func savedRoom(t *testing.T) (hostFixture, *Manager, *fakeClock, *conflictNotifications, string) {
	t.Helper()
	f := newHostFixture(t, time.Hour)
	token := f.host.MintToken("alice", hostFileID)
	clock := newFakeClock(time.Unix(0, 0))
	notifications := &conflictNotifications{}
	m := newTestManager(f.client, clock, WithOnConflictChange(notifications.record))
	observe(m, f.src, hostFileID, "alice", token, true, clock.Now().Add(24*time.Hour))
	mustPutDocumentAs(t, m, f.src, "document-1", "alice")
	m.evaluateAll()
	stats, _ := f.host.Stats(hostFileID)
	if stats.PutCount != 1 {
		t.Fatalf("host putCount = %d, want 1", stats.PutCount)
	}
	return f, m, clock, notifications, token
}

func TestAChangeFromOutsideBetweenTwoSavesEntersConflictAndTheHostKeepsItsBytes(t *testing.T) {
	f, m, clock, notifications, _ := savedRoom(t)
	f.host.Overwrite(hostFileID, []byte("written by another program"))
	mustPutDocumentAs(t, m, f.src, "document-2", "alice")
	clock.Advance(idleFlushInterval)

	m.evaluateAll()

	if !m.Conflict(f.src) {
		t.Fatal("Conflict() = false, want true")
	}
	if got, _ := f.host.Content(hostFileID); string(got) != "written by another program" {
		t.Fatalf("host file = %q, want the bytes of the other program", got)
	}
	if got, want := lastCall(t, notifications), (conflictCall{fileID: hostFileID, inConflict: true, reason: ReasonHostChanged}); got != want {
		t.Fatalf("event = %+v, want %+v", got, want)
	}
}

func TestAForeignLockBeforeTheRefreshEntersConflict(t *testing.T) {
	f, m, clock, notifications, _ := savedRoom(t)
	f.host.SetForeignLock(hostFileID, "other-editor")
	clock.Advance(hostadapter.LockRefreshInterval)

	m.evaluateAll()

	if got, want := lastCall(t, notifications), (conflictCall{fileID: hostFileID, inConflict: true, reason: ReasonForeignLock}); got != want {
		t.Fatalf("event = %+v, want %+v", got, want)
	}
}

func TestALockThatExpiresAtTheHostIsTakenAgainAtTheRefresh(t *testing.T) {
	f, m, clock, _, _ := savedRoom(t)
	f.host.ExpireLock(hostFileID)
	clock.Advance(hostadapter.LockRefreshInterval)

	m.evaluateAll()

	if m.Conflict(f.src) {
		t.Fatal("Conflict() = true, want false")
	}
	if lock, _ := f.host.Lock(hostFileID); lock != lockValueFor(hostFileID) {
		t.Fatalf("host lock = %q, want the lock of the room", lock)
	}
}

func TestAFileInTheTrashGivesNoWriteAccessWithNoLockAndNoPutFile(t *testing.T) {
	f, m, clock, notifications, _ := savedRoom(t)
	f.host.SetCanWrite("alice", false)
	f.host.ExpireLock(hostFileID)
	mustPutDocumentAs(t, m, f.src, "document-2", "alice")
	clock.Advance(idleFlushInterval)

	m.evaluateAll()

	if lock, _ := f.host.Lock(hostFileID); lock != "" {
		t.Fatalf("host lock = %q, want none: the room must not lock", lock)
	}
	if stats, _ := f.host.Stats(hostFileID); stats.PutCount != 1 {
		t.Fatalf("host putCount = %d, want 1", stats.PutCount)
	}
	if got, want := lastCall(t, notifications), (conflictCall{fileID: hostFileID, saveStalled: true, reason: ReasonNoWriteAccess}); got != want {
		t.Fatalf("event = %+v, want %+v", got, want)
	}
}

func TestATokenThatExpiredAtTheHostGivesAccessLost(t *testing.T) {
	f, m, clock, notifications, token := savedRoom(t)
	f.host.ExpireToken(token)
	mustPutDocumentAs(t, m, f.src, "document-2", "alice")
	clock.Advance(idleFlushInterval)

	m.evaluateAll()

	if got, want := lastCall(t, notifications), (conflictCall{fileID: hostFileID, saveStalled: true, reason: ReasonAccessLost}); got != want {
		t.Fatalf("event = %+v, want %+v", got, want)
	}
}

func TestACheckThatTheHostFailsTwiceDoesNotEnterConflictAndTheSaveWorksAfterwards(t *testing.T) {
	f, m, clock, _, _ := savedRoom(t)
	f.host.FailNext(wopitest.OpCheckFileInfo, 2, http.StatusServiceUnavailable)
	mustPutDocumentAs(t, m, f.src, "document-2", "alice")
	clock.Advance(idleFlushInterval)

	for range 3 {
		m.evaluateAll()
		clock.Advance(maxBackoff)
	}

	if m.Conflict(f.src) {
		t.Fatal("Conflict() = true, want false")
	}
	if got, _ := f.host.Content(hostFileID); string(got) != "document-2" {
		t.Fatalf("host file = %q, want document-2", got)
	}
}

func TestAHostThatAnswersTooLargeStopsTheSaveAtOnce(t *testing.T) {
	f, m, clock, notifications, _ := savedRoom(t)
	f.host.FailNext(wopitest.OpPutFile, 100, http.StatusRequestEntityTooLarge)
	mustPutDocumentAs(t, m, f.src, "document-2", "alice")
	clock.Advance(idleFlushInterval)

	m.evaluateAll()

	if got, want := lastCall(t, notifications), (conflictCall{fileID: hostFileID, saveStalled: true, reason: ReasonTooLarge}); got != want {
		t.Fatalf("event = %+v, want %+v", got, want)
	}
}
