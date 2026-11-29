package room

import (
	"testing"
	"time"
)

func TestWriteAccessThatComesBackSavesAgainWithNoNewRequestOfTheUser(t *testing.T) {
	f := newHostFixture(t, time.Hour)
	token := f.host.MintToken("alice", hostFileID)
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(f.client, clock)
	observe(m, f.src, hostFileID, "alice", token, true, clock.Now().Add(9*time.Hour))
	mustPutDocumentAs(t, m, f.src, "ours-1", "alice")
	f.host.SetCanWrite("alice", false)
	m.evaluateAll()
	if got := m.ConflictReason(f.src); got != ReasonNoWriteAccess {
		t.Fatalf("reason = %q, want %q", got, ReasonNoWriteAccess)
	}

	f.host.SetCanWrite("alice", true)
	for range 24 {
		clock.Advance(maxBackoff)
		m.evaluateAll()
	}
	if got, _ := f.host.Content(hostFileID); string(got) != "ours-1" {
		t.Fatalf("host content = %q after 2 h of write access, reason = %q: the room never tried the token again",
			got, m.ConflictReason(f.src))
	}
	if got := m.ConflictReason(f.src); got != "" {
		t.Fatalf("reason = %q after the save, want none", got)
	}
}

func TestTheReasonStaysWhileTheTokenMarkLastsAfterWriteAccessComesBack(t *testing.T) {
	f := newHostFixture(t, time.Hour)
	token := f.host.MintToken("alice", hostFileID)
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(f.client, clock)
	observe(m, f.src, hostFileID, "alice", token, true, clock.Now().Add(9*time.Hour))
	mustPutDocumentAs(t, m, f.src, "ours-1", "alice")
	f.host.SetCanWrite("alice", false)
	m.evaluateAll()
	f.host.SetCanWrite("alice", true)
	clock.Advance(failedTokenTTL / 2)
	m.evaluateAll()
	if got := m.ConflictReason(f.src); got != ReasonNoWriteAccess || !m.SaveStalled(f.src) {
		t.Fatalf("reason = %q, stalled = %v, want no-write-access and a stalled save while the token mark lasts", got, m.SaveStalled(f.src))
	}
}

// The worst case from "access back" to "saved" is the back-off after the last failed try, at most
// maxBackoff, plus one pass of the loop.
func TestTheTimeFromAccessBackToSavedIsAtMostTheBackoffCapPlusOnePass(t *testing.T) {
	f := newHostFixture(t, time.Hour)
	token := f.host.MintToken("alice", hostFileID)
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(f.client, clock)
	observe(m, f.src, hostFileID, "alice", token, true, clock.Now().Add(48*time.Hour))
	mustPutDocumentAs(t, m, f.src, "ours-1", "alice")
	f.host.SetCanWrite("alice", false)
	m.evaluateAll()
	for range 12 {
		clock.Advance(maxBackoff)
		m.evaluateAll()
	}

	// The access comes back right after a failed try: the next try is a full back-off away.
	aligned := false
	for range 2 * int(maxBackoff/defaultPollInterval) {
		m.mu.Lock()
		aligned = m.rooms[f.src].lastSaveAttemptAt.Equal(clock.Now())
		m.mu.Unlock()
		if aligned {
			break
		}
		clock.Advance(defaultPollInterval)
		m.evaluateAll()
	}
	if !aligned {
		t.Fatal("the clock never aligned with a failed try")
	}
	f.host.SetCanWrite("alice", true)
	var waited time.Duration
	for waited <= maxBackoff+defaultPollInterval {
		if got, _ := f.host.Content(hostFileID); string(got) == "ours-1" {
			return
		}
		clock.Advance(defaultPollInterval)
		waited += defaultPollInterval
		m.evaluateAll()
	}
	t.Fatalf("not saved %v after the access came back, want at most %v", waited, maxBackoff+defaultPollInterval)
}
