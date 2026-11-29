package room

import (
	"context"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

func handOffRoom(t *testing.T, client *fakeClient, saved *savedCalls) (*Manager, *fakeClock) {
	t.Helper()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock, WithOnHostSaved(saved.record))
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(24*time.Hour))
	return m, clock
}

func handOffCtx(t *testing.T, d time.Duration) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), d)
	t.Cleanup(cancel)
	return ctx
}

// wantNoLaterWork checks that no pass, no flush, and no close of the room touches the host.
func wantNoLaterWork(t *testing.T, m *Manager, clock *fakeClock, client *fakeClient) {
	t.Helper()
	puts, locks, refreshes := client.putCount(), client.lockCount(), client.refreshCount()
	putMeta(t, m, "later", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 9, Full: true})
	m.OnLeave("f-1", "alice", true)
	clock.Advance(2 * time.Hour)
	m.evaluateAll()
	if err := m.Shutdown(handOffCtx(t, time.Second)); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}
	if client.putCount() != puts || client.lockCount() != locks || client.refreshCount() != refreshes {
		t.Fatalf("host calls after the handoff: put %d lock %d refresh %d, want %d %d %d",
			client.putCount(), client.lockCount(), client.refreshCount(), puts, locks, refreshes)
	}
	if client.unlockCount() != 0 {
		t.Fatalf("unlockCount = %d, want 0: the new owner uses the same lock value", client.unlockCount())
	}
}

func TestHandOffOfADirtyRoomSavesOnceAndSendsTheHostVersion(t *testing.T) {
	client := newFakeClient()
	var saved savedCalls
	m, _ := handOffRoom(t, client, &saved)
	putMeta(t, m, "doc", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 7, Full: true})

	if err := m.HandOff(handOffCtx(t, time.Second), "f-1"); err != nil {
		t.Fatalf("HandOff() error = %v", err)
	}
	if client.putCount() != 1 || string(client.lastPut().body) != "doc" {
		t.Fatalf("putCount = %d, want one save of the document", client.putCount())
	}
	want := SavedVersion{Version: "1", Epoch: "e1", Instance: "i1", Pos: 7}
	if got := saved.snapshot(); len(got) != 1 || got[0].saved != want {
		t.Fatalf("host-saved calls = %+v, want one with %+v", got, want)
	}

	m.DropHandedOff("f-1")
	if ids := m.FileIDs(); len(ids) != 0 {
		t.Fatalf("rooms after DropHandedOff = %v, want none", ids)
	}
	if client.unlockCount() != 0 {
		t.Fatalf("unlockCount = %d, want 0", client.unlockCount())
	}
}

func TestHandOffOfACleanRoomMakesNoSave(t *testing.T) {
	client := newFakeClient()
	var saved savedCalls
	m, clock := handOffRoom(t, client, &saved)

	if err := m.HandOff(handOffCtx(t, time.Second), "f-1"); err != nil {
		t.Fatalf("HandOff() error = %v", err)
	}
	if client.putCount() != 0 {
		t.Fatalf("putCount = %d, want 0", client.putCount())
	}
	wantNoLaterWork(t, m, clock, client)
}

func TestHandOffOfARoomInConflictMakesNoSave(t *testing.T) {
	client := newFakeClient()
	var saved savedCalls
	m, _ := handOffRoom(t, client, &saved)
	putMeta(t, m, "doc", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 7, Full: true})
	m.mu.Lock()
	rs := m.byFileID["f-1"]
	m.mu.Unlock()
	m.enterConflict(rs, "", false)

	if err := m.HandOff(handOffCtx(t, time.Second), "f-1"); err != nil {
		t.Fatalf("HandOff() error = %v", err)
	}
	if client.putCount() != 0 || len(saved.snapshot()) != 0 {
		t.Fatalf("putCount = %d, want 0 for a room in conflict", client.putCount())
	}
	m.DropHandedOff("f-1")
	if ids := m.FileIDs(); len(ids) != 0 {
		t.Fatalf("rooms = %v, want none", ids)
	}
}

func TestHandOffWithAFailingSaveReturnsTheErrorAndKeepsNoUnlock(t *testing.T) {
	client := newFakeClient()
	client.failNext(opPut, 5, errHost503)
	var saved savedCalls
	m, _ := handOffRoom(t, client, &saved)
	putMeta(t, m, "doc", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 7, Full: true})

	if err := m.HandOff(handOffCtx(t, time.Second), "f-1"); err == nil {
		t.Fatal("HandOff() returned no error for a failed save")
	}
	if len(saved.snapshot()) != 0 {
		t.Fatal("a failed save sent a host version")
	}
	m.DropHandedOff("f-1")
	if ids := m.FileIDs(); len(ids) != 0 {
		t.Fatalf("rooms = %v, want the room deleted after a failed save", ids)
	}
	if client.unlockCount() != 0 {
		t.Fatalf("unlockCount = %d, want 0", client.unlockCount())
	}
}

func TestHandOffEndsAtTheLimitWhenTheSaveHangs(t *testing.T) {
	client := newFakeClient()
	client.putDelay = 400 * time.Millisecond
	var saved savedCalls
	m, _ := handOffRoom(t, client, &saved)
	putMeta(t, m, "doc", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 7, Full: true})

	start := time.Now()
	err := m.HandOff(handOffCtx(t, 40*time.Millisecond), "f-1")
	if err == nil || time.Since(start) > 300*time.Millisecond {
		t.Fatalf("HandOff() = %v after %v, want the context error at the limit", err, time.Since(start))
	}
	m.DropHandedOff("f-1")
	if ids := m.FileIDs(); len(ids) != 0 {
		t.Fatalf("rooms = %v, want none", ids)
	}
}

func TestHandedOffRoomGetsNoLaterPassNoFlushAndNoUnlock(t *testing.T) {
	client := newFakeClient()
	var saved savedCalls
	m, clock := handOffRoom(t, client, &saved)
	putMeta(t, m, "doc", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 7, Full: true})
	if err := m.HandOff(handOffCtx(t, time.Second), "f-1"); err != nil {
		t.Fatalf("HandOff() error = %v", err)
	}
	wantNoLaterWork(t, m, clock, client)
}

func TestHandOffOfAnUnknownFileDoesNothing(t *testing.T) {
	client := newFakeClient()
	var saved savedCalls
	m, _ := handOffRoom(t, client, &saved)
	if err := m.HandOff(handOffCtx(t, time.Second), "f-other"); err != nil {
		t.Fatalf("HandOff() error = %v", err)
	}
	m.DropHandedOff("f-other")
	if ids := m.FileIDs(); len(ids) != 1 {
		t.Fatalf("rooms = %v, want the room of the other file", ids)
	}
}

func TestShutdownAfterAHandOffSavesTheRoomNoSecondTime(t *testing.T) {
	client := newFakeClient()
	var saved savedCalls
	m, _ := handOffRoom(t, client, &saved)
	putMeta(t, m, "doc", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 7, Full: true})
	if err := m.HandOff(handOffCtx(t, time.Second), "f-1"); err != nil {
		t.Fatalf("HandOff() error = %v", err)
	}
	m.DropHandedOff("f-1")
	if err := m.Shutdown(handOffCtx(t, time.Second)); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}
	if client.putCount() != 1 || client.unlockCount() != 0 {
		t.Fatalf("putCount = %d, unlockCount = %d, want 1 and 0", client.putCount(), client.unlockCount())
	}
}
