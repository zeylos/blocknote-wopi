package room

import (
	"testing"
	"time"
)

func TestTimingsShortenTheLockRefreshInterval(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock, WithTimings(Timings{LockRefresh: time.Second}))
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	mustPutDocumentAs(t, m, testWopiSrc, "doc", "alice")
	m.evaluateAll()

	clock.Advance(500 * time.Millisecond)
	m.evaluateAll()
	if got := client.refreshCount(); got != 0 {
		t.Fatalf("refreshCount before the interval = %d, want 0", got)
	}
	clock.Advance(500 * time.Millisecond)
	m.evaluateAll()
	if got := client.refreshCount(); got != 1 {
		t.Fatalf("refreshCount after the interval = %d, want 1", got)
	}
}

func TestTimingsShortenTheStalledWindow(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock, WithTimings(Timings{StalledWindow: 5 * time.Second}))
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	mustPutDocumentAs(t, m, testWopiSrc, "doc", "alice")
	client.failNext(opPut, 100, errHost503)
	m.evaluateAll()

	clock.Advance(4 * time.Second)
	if m.SaveStalled(testWopiSrc) {
		t.Fatal("SaveStalled() = true before the window")
	}
	clock.Advance(time.Second)
	if !m.SaveStalled(testWopiSrc) {
		t.Fatal("SaveStalled() = false after the window")
	}
}

func TestConflictStateGivesTheThreeValuesOfOneState(t *testing.T) {
	m, client, _ := saveFirstThenChangeHost(t)
	client.hostLock = "carol"
	m.evaluateAll()

	inConflict, stalled, reason := m.ConflictState(testWopiSrc)
	if !inConflict || stalled || reason != ReasonForeignLock {
		t.Fatalf("ConflictState() = %v, %v, %q, want true, false, %q", inConflict, stalled, reason, ReasonForeignLock)
	}
	if inConflict, stalled, reason = m.ConflictState("https://drive.example/wopi/files/none"); inConflict || stalled || reason != "" {
		t.Fatalf("ConflictState() of an unknown file = %v, %v, %q, want the empty state", inConflict, stalled, reason)
	}
}
