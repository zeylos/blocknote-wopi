package room

import (
	"context"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

// A conflict can start before any document exists: the eager lock meets a
// foreign lock. "Overwrite" then has nothing to write, and a save would put an
// empty file on the host.
func TestOverwriteOfAConflictWithNoDocumentWritesNothing(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	client.queueLockConflicts("tok-a", wopiclient.ErrLockConflict{CurrentLock: "foreign"})

	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	m.evaluateAll()
	if !m.Conflict(testWopiSrc) {
		t.Fatal("the foreign lock did not start a conflict")
	}
	if _, ok := m.GetDocument(testWopiSrc); ok {
		t.Fatal("the room holds a document that nobody pushed")
	}

	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatalf("ResolveConflict(overwrite) error = %v", err)
	}
	m.evaluateAll()
	if err := m.Shutdown(context.Background()); err != nil {
		t.Fatalf("Shutdown error = %v", err)
	}
	if n := client.putCount(); n != 0 {
		t.Fatalf("PutFile ran %d times for a room that holds no document", n)
	}
}

func TestShutdownAndCloseWriteNothingForARoomThatNobodyPushedTo(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)

	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	m.OnJoin("f-1", "alice", true)
	m.evaluateAll()
	m.OnLeave("f-1", "alice", true)
	clock.Advance(closeGrace + time.Second)
	m.evaluateAll()
	if err := m.Shutdown(context.Background()); err != nil {
		t.Fatalf("Shutdown error = %v", err)
	}
	if n := client.putCount(); n != 0 {
		t.Fatalf("PutFile ran %d times, want 0: the room never held a pushed document", n)
	}
}

func TestAnEmptyPushedDocumentIsStillWritten(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)

	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	if err := m.PutDocument(testWopiSrc, nil, fileapi.DocumentMeta{UserID: "alice"}); err != nil {
		t.Fatal(err)
	}
	m.evaluateAll()
	if n := client.putCount(); n != 1 || len(client.lastPut().body) != 0 {
		t.Fatalf("PutFile ran %d times, want 1 with an empty body", n)
	}
}

// The save loop and ResolveConflict each guard against a write with no document.
// Each test breaks one guard and keeps the other, so that a removed guard is seen.
func TestOverwriteWithNoDocumentLeavesTheRoomClean(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	client.queueLockConflicts("tok-a", wopiclient.ErrLockConflict{CurrentLock: "foreign"})

	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	m.evaluateAll()
	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatalf("ResolveConflict(overwrite) error = %v", err)
	}

	m.mu.Lock()
	dirty := m.rooms[testWopiSrc].dirty
	m.mu.Unlock()
	if dirty {
		t.Fatal("a room with no document is dirty after overwrite")
	}
}

func TestPerformSaveWritesNothingForADirtyRoomWithNoDocument(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)

	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	m.mu.Lock()
	rs := m.rooms[testWopiSrc]
	rs.dirty = true
	rs.document = nil
	m.mu.Unlock()

	m.performSave(context.Background(), rs, clock.Now())

	m.mu.Lock()
	dirty := rs.dirty
	m.mu.Unlock()
	if n := client.putCount(); n != 0 {
		t.Fatalf("PutFile ran %d times for a room with no document", n)
	}
	if dirty {
		t.Fatal("the room stays dirty after a save with no document")
	}
}
