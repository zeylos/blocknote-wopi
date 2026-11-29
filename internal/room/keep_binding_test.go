package room

import (
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/hostadapter"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
	"github.com/zeylos/blocknote-wopi/internal/wopitest"
)

var allHostOps = []wopitest.Op{
	wopitest.OpCheckFileInfo, wopitest.OpGetFile, wopitest.OpPutFile,
	wopitest.OpLock, wopitest.OpRefreshLock, wopitest.OpUnlock,
}

// conflictAfterOutsideChange saves "ours-1", lets another program write "theirs-1", pushes "ours-2",
// and runs the pass that finds the change.
func conflictAfterOutsideChange(t *testing.T, f hostFixture) (*Manager, *fakeClock) {
	t.Helper()
	token := f.host.MintToken("alice", hostFileID)
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(f.client, clock)
	observe(m, f.src, hostFileID, "alice", token, true, clock.Now().Add(24*time.Hour))
	mustPutDocumentAs(t, m, f.src, "ours-1", "alice")
	m.evaluateAll()
	if got, _ := f.host.Content(hostFileID); string(got) != "ours-1" {
		t.Fatalf("host content = %q, want ours-1", got)
	}
	f.host.Overwrite(hostFileID, []byte("theirs-1"))
	mustPutDocumentAs(t, m, f.src, "ours-2", "alice")
	clock.Advance(hostadapter.ServerSaveInterval)
	m.evaluateAll()
	if !m.Conflict(f.src) {
		t.Fatal("no conflict after the first outside change")
	}
	return m, clock
}

func hostLockOf(f hostFixture) string {
	lock, _ := f.host.Lock(hostFileID)
	return lock
}

func TestKeepThenOutageThenSecondChangeEntersConflictAndWritesNothing(t *testing.T) {
	f := newHostFixture(t, time.Hour)
	m, clock := conflictAfterOutsideChange(t, f)
	if err := m.ResolveConflict(f.src, true); err != nil {
		t.Fatalf("ResolveConflict() error = %v", err)
	}
	for _, op := range allHostOps {
		f.host.FailNext(op, 1<<20, 503)
	}
	for range 12 {
		clock.Advance(maxBackoff)
		m.evaluateAll()
	}
	f.host.ExpireLock(hostFileID)
	f.host.Overwrite(hostFileID, []byte("theirs-2"))
	for _, op := range allHostOps {
		f.host.FailNext(op, 0, 0)
	}
	clock.Advance(maxBackoff)
	m.evaluateAll()

	got, _ := f.host.Content(hostFileID)
	if string(got) != "theirs-2" || !m.Conflict(f.src) || m.ConflictReason(f.src) != ReasonHostChanged {
		t.Fatalf("host content = %q, conflict = %v, reason = %q, want theirs-2, a new conflict, host-changed",
			got, m.Conflict(f.src), m.ConflictReason(f.src))
	}
}

func TestKeepDoesNotBreakAForeignLockThatTheUserDidNotSee(t *testing.T) {
	f := newHostFixture(t, 30*time.Minute)
	m, clock := conflictAfterOutsideChange(t, f)
	if got := m.ConflictReason(f.src); got != ReasonHostChanged {
		t.Fatalf("reason = %q, want %q: no foreign lock held the file", got, ReasonHostChanged)
	}
	clock.Advance(time.Minute)
	f.host.ExpireLock(hostFileID)
	f.host.SetForeignLock(hostFileID, "other-editor")
	f.host.Overwrite(hostFileID, []byte("theirs-2"))

	if err := m.ResolveConflict(f.src, true); err != nil {
		t.Fatalf("ResolveConflict() error = %v", err)
	}
	m.evaluateAll()

	got, _ := f.host.Content(hostFileID)
	if lock := hostLockOf(f); lock != "other-editor" || string(got) != "theirs-2" {
		t.Fatalf("host lock = %q, content = %q, reason = %q: keep broke the lock of another editor and overwrote its save",
			lock, got, m.ConflictReason(f.src))
	}
	if !m.Conflict(f.src) || m.ConflictReason(f.src) != ReasonForeignLock {
		t.Fatalf("conflict = %v, reason = %q, want a new conflict with the reason foreign-lock", m.Conflict(f.src), m.ConflictReason(f.src))
	}
}

func TestKeepDoesNotBreakAForeignLockThatAppearsWithTheSameVersion(t *testing.T) {
	f := newHostFixture(t, 30*time.Minute)
	m, clock := conflictAfterOutsideChange(t, f)
	clock.Advance(time.Minute)
	f.host.ExpireLock(hostFileID)
	f.host.SetForeignLock(hostFileID, "other-editor")

	if err := m.ResolveConflict(f.src, true); err != nil {
		t.Fatalf("ResolveConflict() error = %v", err)
	}
	m.evaluateAll()

	got, _ := f.host.Content(hostFileID)
	if lock := hostLockOf(f); lock != "other-editor" || string(got) != "theirs-1" {
		t.Fatalf("host lock = %q, content = %q, want the lock and the file of the other editor", lock, got)
	}
	if !m.Conflict(f.src) || m.ConflictReason(f.src) != ReasonForeignLock {
		t.Fatalf("conflict = %v, reason = %q, want a new conflict with the reason foreign-lock", m.Conflict(f.src), m.ConflictReason(f.src))
	}
}

func TestAVersionConflictRecordsTheForeignLockAndOneKeepTakesItOver(t *testing.T) {
	f := newHostFixture(t, 30*time.Minute)
	token := f.host.MintToken("alice", hostFileID)
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(f.client, clock)
	observe(m, f.src, hostFileID, "alice", token, true, clock.Now().Add(24*time.Hour))
	mustPutDocumentAs(t, m, f.src, "ours-1", "alice")
	m.evaluateAll()
	f.host.ExpireLock(hostFileID)
	f.host.SetForeignLock(hostFileID, "other-editor")
	f.host.Overwrite(hostFileID, []byte("theirs-1"))
	mustPutDocumentAs(t, m, f.src, "ours-2", "alice")
	clock.Advance(hostadapter.ServerSaveInterval)
	m.evaluateAll()
	if got := m.ConflictReason(f.src); got != ReasonForeignLock {
		t.Fatalf("reason = %q, want %q", got, ReasonForeignLock)
	}

	if err := m.ResolveConflict(f.src, true); err != nil {
		t.Fatalf("ResolveConflict() error = %v", err)
	}
	m.evaluateAll()

	got, _ := f.host.Content(hostFileID)
	if string(got) != "ours-2" || m.Conflict(f.src) || hostLockOf(f) != lockValueFor(hostFileID) {
		t.Fatalf("host content = %q, conflict = %v, lock = %q, want one keep to write ours-2 under the lock of the room",
			got, m.Conflict(f.src), hostLockOf(f))
	}
}

func TestAReadOfTheLockThatFailsLeavesAConflictWithNoLock(t *testing.T) {
	m, client, _ := saveFirstThenChangeHost(t)
	client.hostLock = "carol"
	client.failNext(opGetLock, 1, errHost503)
	m.evaluateAll()
	if !m.Conflict(testWopiSrc) || m.ConflictReason(testWopiSrc) != ReasonHostChanged {
		t.Fatalf("conflict = %v, reason = %q, want host-changed: the failed read records no lock", m.Conflict(testWopiSrc), m.ConflictReason(testWopiSrc))
	}
}

func TestKeepForAnotherForeignLockThanTheOneThatTheUserSawEntersANewConflict(t *testing.T) {
	m, client, _ := saveFirstThenChangeHost(t)
	client.hostLock = "carol"
	m.evaluateAll()
	if got := m.ConflictReason(testWopiSrc); got != ReasonForeignLock {
		t.Fatalf("reason = %q, want %q", got, ReasonForeignLock)
	}
	client.failNext(opRelock, 1, wopiclient.ErrLockConflict{CurrentLock: "dave"})
	puts := client.putCount()

	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatalf("ResolveConflict() error = %v", err)
	}
	m.evaluateAll()

	if !m.Conflict(testWopiSrc) || m.ConflictReason(testWopiSrc) != ReasonForeignLock || client.putCount() != puts {
		t.Fatalf("conflict = %v, reason = %q, puts = %d, want a new foreign-lock conflict and no write", m.Conflict(testWopiSrc), m.ConflictReason(testWopiSrc), client.putCount())
	}
}

func TestKeepOfAConflictWithNoVersionPinsTheVersionOfTheFirstCheck(t *testing.T) {
	f := newHostFixture(t, 30*time.Minute)
	token := f.host.MintToken("alice", hostFileID)
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(f.client, clock)
	observe(m, f.src, hostFileID, "alice", token, true, clock.Now().Add(24*time.Hour))
	mustPutDocumentAs(t, m, f.src, "ours-1", "alice")
	m.evaluateAll()
	f.host.ExpireLock(hostFileID)
	f.host.SetForeignLock(hostFileID, "other-editor")
	mustPutDocumentAs(t, m, f.src, "ours-2", "alice")
	clock.Advance(hostadapter.ServerSaveInterval)
	m.evaluateAll()
	if !m.Conflict(f.src) || m.ConflictReason(f.src) != ReasonForeignLock {
		t.Fatalf("conflict = %v, reason = %q, want a foreign-lock conflict from the lock call", m.Conflict(f.src), m.ConflictReason(f.src))
	}

	if err := m.ResolveConflict(f.src, true); err != nil {
		t.Fatalf("ResolveConflict() error = %v", err)
	}
	f.host.FailNext(wopitest.OpPutFile, 1<<20, 503)
	m.evaluateAll()
	f.host.Overwrite(hostFileID, []byte("theirs-2"))
	f.host.FailNext(wopitest.OpPutFile, 0, 0)
	clock.Advance(maxBackoff)
	m.evaluateAll()

	got, _ := f.host.Content(hostFileID)
	if string(got) != "theirs-2" || !m.Conflict(f.src) || m.ConflictReason(f.src) != ReasonHostChanged {
		t.Fatalf("host content = %q, conflict = %v, reason = %q, want theirs-2 and a new host-changed conflict",
			got, m.Conflict(f.src), m.ConflictReason(f.src))
	}
}
