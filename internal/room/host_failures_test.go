package room

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

// failingRoom is a dirty room whose host calls the test can break. The notifications record each state event.
func failingRoom(t *testing.T) (*Manager, *fakeClient, *fakeClock, *conflictNotifications) {
	t.Helper()
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	notifications := &conflictNotifications{}
	m := newTestManager(client, clock, WithOnConflictChange(notifications.record))
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(24*time.Hour))
	return m, client, clock, notifications
}

func lastCall(t *testing.T, n *conflictNotifications) conflictCall {
	t.Helper()
	calls := n.snapshot()
	if len(calls) == 0 {
		t.Fatal("no conflict-state event, want one")
	}
	return calls[len(calls)-1]
}

func TestEachReasonValueReachesThePagesWhenItStartsAndEndsWithEmpty(t *testing.T) {
	tests := []struct {
		name   string
		setup  func(c *fakeClient)
		reason string
		// atOnce is true when the stall starts at the first failed save.
		atOnce bool
	}{
		{"every token answers 401", func(c *fakeClient) {
			c.mu.Lock()
			c.noWriteTokens["tok-a"] = true
			c.mu.Unlock()
		}, ReasonNoWriteAccess, true},
		{"every token answers 403", func(c *fakeClient) { c.reject("tok-a") }, ReasonAccessLost, true},
		{"the host answers 413", func(c *fakeClient) { c.failNext(opPut, 1000, errHost413) }, ReasonTooLarge, true},
		{"the host answers 404", func(c *fakeClient) { c.failNext(opPut, 1000, errHost404) }, ReasonHostError, false},
		{"the host answers 500", func(c *fakeClient) { c.failNext(opPut, 1000, errHost500) }, ReasonHostError, false},
		{"the host answers 503", func(c *fakeClient) { c.failNext(opPut, 1000, errHost503) }, ReasonHostError, false},
		{"the call times out", func(c *fakeClient) { c.failNext(opPut, 1000, context.DeadlineExceeded) }, ReasonHostError, false},
		{"the network fails", func(c *fakeClient) { c.failNext(opPut, 1000, errors.New("connection refused")) }, ReasonHostError, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			m, client, clock, notifications := failingRoom(t)
			tt.setup(client)
			mustPutDocument(t, m, "doc")

			m.evaluateAll()
			calls := notifications.snapshot()
			if tt.atOnce {
				if want := (conflictCall{fileID: "f-1", saveStalled: true, reason: tt.reason}); len(calls) != 1 || calls[0] != want {
					t.Fatalf("events after the first failure = %+v, want [%+v]", calls, want)
				}
			} else if len(calls) != 0 {
				t.Fatalf("events after the first failure = %+v, want none before the window of 60 s", calls)
			}

			clock.Advance(saveStalledWindow)
			m.evaluateAll()
			want := conflictCall{fileID: "f-1", saveStalled: true, reason: tt.reason}
			if got := lastCall(t, notifications); got != want {
				t.Fatalf("last event = %+v, want %+v", got, want)
			}
			if got := m.ConflictReason(testWopiSrc); got != tt.reason {
				t.Fatalf("ConflictReason() = %q, want %q", got, tt.reason)
			}

			client.mu.Lock()
			client.opErrors = nil
			client.rejectTokens = map[string]bool{}
			client.noWriteTokens = map[string]bool{}
			client.mu.Unlock()
			m.mu.Lock()
			m.rooms[testWopiSrc].tokens["alice"].canWrite = true
			m.rooms[testWopiSrc].failedTokens = map[string]time.Time{}
			m.mu.Unlock()
			clock.Advance(maxBackoff)
			m.evaluateAll()
			if got, want := lastCall(t, notifications), (conflictCall{fileID: "f-1"}); got != want {
				t.Fatalf("event after the save worked = %+v, want %+v: the reason is empty again", got, want)
			}
			if got := m.ConflictReason(testWopiSrc); got != "" {
				t.Fatalf("ConflictReason() = %q, want empty", got)
			}
		})
	}
}

func TestTheStallComesAfter60SecondsOfFailures(t *testing.T) {
	m, client, clock, notifications := failingRoom(t)
	client.failNext(opPut, 1000, errHost503)
	mustPutDocument(t, m, "doc")
	m.evaluateAll()

	clock.Advance(59 * time.Second)
	m.evaluateAll()
	if m.SaveStalled(testWopiSrc) || len(notifications.snapshot()) != 0 {
		t.Fatal("SaveStalled() = true after 59 s, want false")
	}

	clock.Advance(time.Second)
	m.evaluateAll()
	if !m.SaveStalled(testWopiSrc) {
		t.Fatal("SaveStalled() = false after 60 s, want true")
	}
}

func TestAChangeOfTheReasonDuringAStallSendsAnEvent(t *testing.T) {
	m, client, clock, notifications := failingRoom(t)
	client.failNext(opPut, 1000, errHost503)
	mustPutDocument(t, m, "doc")
	m.evaluateAll()
	clock.Advance(saveStalledWindow)
	m.evaluateAll()
	if got := lastCall(t, notifications); got.reason != ReasonHostError {
		t.Fatalf("reason = %q, want %q", got.reason, ReasonHostError)
	}

	client.mu.Lock()
	client.opErrors = nil
	client.mu.Unlock()
	client.reject("tok-a")
	clock.Advance(maxBackoff)
	m.evaluateAll()

	calls := notifications.snapshot()
	if len(calls) != 2 || calls[1] != (conflictCall{fileID: "f-1", saveStalled: true, reason: ReasonAccessLost}) {
		t.Fatalf("events = %+v, want a second event with the reason %q", calls, ReasonAccessLost)
	}
}

func TestARoomWithNoUsableTokenGivesAccessLost(t *testing.T) {
	m, _, clock, notifications := failingRoom(t)
	mustPutDocument(t, m, "doc")
	clock.Advance(25 * time.Hour)
	m.evaluateAll()

	if got, want := lastCall(t, notifications), (conflictCall{fileID: "f-1", saveStalled: true, reason: ReasonAccessLost}); got != want {
		t.Fatalf("event = %+v, want %+v", got, want)
	}
}

func TestAnEmptyLadderKeepsTheReasonNoWriteAccess(t *testing.T) {
	m, client, clock, _ := failingRoom(t)
	client.mu.Lock()
	client.noWriteTokens["tok-a"] = true
	client.mu.Unlock()
	mustPutDocument(t, m, "doc")
	m.evaluateAll()
	clock.Advance(maxBackoff)
	m.evaluateAll()

	if got := m.ConflictReason(testWopiSrc); got != ReasonNoWriteAccess {
		t.Fatalf("ConflictReason() = %q, want %q: a pass with no token must not hide it", got, ReasonNoWriteAccess)
	}
}

func TestAConflictReasonComesBeforeAStallReason(t *testing.T) {
	m, client, _, notifications := failingRoom(t)
	client.queueLockConflicts("tok-a", wopiclientConflict("other"))
	mustPutDocument(t, m, "doc")
	m.evaluateAll()

	if got, want := lastCall(t, notifications), (conflictCall{fileID: "f-1", inConflict: true, reason: ReasonForeignLock}); got != want {
		t.Fatalf("event = %+v, want %+v", got, want)
	}
}

func wopiclientConflict(current string) wopiclient.ErrLockConflict {
	return wopiclient.ErrLockConflict{CurrentLock: current}
}

// roomWithLockAndVersion saves one document and leaves the lock 10 minutes old, so that the next pass refreshes it.
func roomWithLockAndVersion(t *testing.T) (*Manager, *fakeClient, *fakeClock, *conflictNotifications) {
	t.Helper()
	m, client, clock, notifications := failingRoom(t)
	mustPutDocument(t, m, "doc")
	m.evaluateAll()
	if client.putCount() != 1 {
		t.Fatalf("putCount = %d, want 1", client.putCount())
	}
	clock.Advance(10 * time.Minute)
	return m, client, clock, notifications
}

func TestAFailedRefreshWaitsLikeAFailedSave(t *testing.T) {
	m, client, clock, _ := roomWithLockAndVersion(t)
	client.failNext(opRefresh, 1000, errHost503)

	m.evaluateAll()
	if client.refreshCount() != 1 || client.checkCount() != 1 {
		t.Fatalf("after the first failure: refresh %d, check %d, want 1 and 1", client.refreshCount(), client.checkCount())
	}

	for range 3 {
		clock.Advance(300 * time.Millisecond)
		m.evaluateAll()
	}
	if client.refreshCount() != 1 || client.checkCount() != 1 {
		t.Fatalf("0.9 s after: refresh %d, check %d, want no new call (the old loop retried each pass)", client.refreshCount(), client.checkCount())
	}

	clock.Advance(initialBackoff)
	m.evaluateAll()
	if client.refreshCount() != 2 || client.checkCount() != 2 {
		t.Fatalf("after 1 s: refresh %d, check %d, want 2 and 2", client.refreshCount(), client.checkCount())
	}

	clock.Advance(initialBackoff)
	m.evaluateAll()
	if client.refreshCount() != 2 {
		t.Fatalf("refreshCount = %d after 1 s of a 2 s wait, want 2", client.refreshCount())
	}
	clock.Advance(initialBackoff)
	m.evaluateAll()
	if client.refreshCount() != 3 {
		t.Fatalf("refreshCount = %d after 2 s, want 3: the wait doubles", client.refreshCount())
	}
}

func TestTheWaitOfAFailedRefreshStopsAtFiveMinutesAndAnEndsWithASuccess(t *testing.T) {
	m, client, clock, _ := roomWithLockAndVersion(t)
	client.failNext(opRefresh, 1000, errHost503)
	for range 12 {
		m.evaluateAll()
		clock.Advance(maxBackoff)
	}
	m.mu.Lock()
	backoff := m.rooms[testWopiSrc].lockBackoff
	m.mu.Unlock()
	if backoff != maxBackoff {
		t.Fatalf("lockBackoff = %v, want %v", backoff, maxBackoff)
	}

	client.mu.Lock()
	client.opErrors = nil
	client.mu.Unlock()
	m.evaluateAll()
	m.mu.Lock()
	backoff = m.rooms[testWopiSrc].lockBackoff
	m.mu.Unlock()
	if backoff != 0 {
		t.Fatalf("lockBackoff after a refresh that worked = %v, want 0", backoff)
	}
}

func TestARefreshThatFailsInEachWayIsNotAConflict(t *testing.T) {
	failures := map[string]error{
		"404":     errHost404,
		"413":     errHost413,
		"500":     errHost500,
		"503":     errHost503,
		"timeout": context.DeadlineExceeded,
	}
	for name, failure := range failures {
		t.Run(name, func(t *testing.T) {
			m, client, _, _ := roomWithLockAndVersion(t)
			client.failNext(opRefresh, 1000, failure)

			m.evaluateAll()
			m.evaluateAll()

			if m.Conflict(testWopiSrc) {
				t.Fatal("Conflict() = true, want false")
			}
			if got := client.refreshCount(); got != 1 {
				t.Fatalf("refreshCount = %d, want 1: the second pass waits", got)
			}
		})
	}
}

func TestARefreshWithAForeignLockEntersConflict(t *testing.T) {
	m, client, _, notifications := roomWithLockAndVersion(t)
	client.queueRefreshConflicts("tok-a", wopiclientConflict("other-editor"))

	m.evaluateAll()

	if !m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = false, want true")
	}
	if got, want := lastCall(t, notifications), (conflictCall{fileID: "f-1", inConflict: true, reason: ReasonForeignLock}); got != want {
		t.Fatalf("event = %+v, want %+v", got, want)
	}
	m.mu.Lock()
	haveLock := m.rooms[testWopiSrc].haveLock
	m.mu.Unlock()
	if haveLock {
		t.Fatal("haveLock = true, want false: the lock is not ours")
	}
}

func TestARefreshWithOurOwnLockIdCountsAsHeld(t *testing.T) {
	m, client, clock, _ := roomWithLockAndVersion(t)
	client.queueRefreshConflicts("tok-a", wopiclientConflict(lockValueFor("f-1")))

	m.evaluateAll()

	if m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = true, want false")
	}
	clock.Advance(time.Minute)
	m.evaluateAll()
	if got := client.refreshCount(); got != 1 {
		t.Fatalf("refreshCount = %d, want 1: the lock counts as fresh", got)
	}
}

func TestARefreshWithAnEmptyLockIdTakesTheLockAgain(t *testing.T) {
	m, client, _, _ := roomWithLockAndVersion(t)
	locks := client.lockCount()
	client.queueRefreshConflicts("tok-a", wopiclientConflict(""))

	m.evaluateAll()

	if m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = true, want false")
	}
	if got := client.lockCount(); got != locks+1 {
		t.Fatalf("lockCount = %d, want %d: a new Lock after the empty 409", got, locks+1)
	}
}

func TestAnEagerLockThatFailsWaitsBeforeTheNextTry(t *testing.T) {
	failures := map[string]error{"404": errHost404, "413": errHost413, "503": errHost503, "timeout": context.DeadlineExceeded}
	for name, failure := range failures {
		t.Run(name, func(t *testing.T) {
			m, client, clock, _ := failingRoom(t)
			client.failNext(opLock, 1, failure)

			m.evaluateAll()
			m.evaluateAll()
			if got := client.lockCount(); got != 1 {
				t.Fatalf("lockCount = %d, want 1: the second pass waits", got)
			}

			clock.Advance(initialBackoff)
			m.evaluateAll()
			if got := client.lockCount(); got != 2 {
				t.Fatalf("lockCount = %d, want 2 after the wait", got)
			}
			m.mu.Lock()
			haveLock := m.rooms[testWopiSrc].haveLock
			m.mu.Unlock()
			if !haveLock {
				t.Fatal("haveLock = false, want true after the second try")
			}
		})
	}
}

func TestAPutFileWithAForeignLockAfterAGoodLockEntersConflict(t *testing.T) {
	m, client, _, notifications := failingRoom(t)
	client.queuePutConflicts("tok-a", wopiclientConflict("other-editor"))
	mustPutDocument(t, m, "doc")

	m.evaluateAll()

	if !m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = false, want true")
	}
	if got, want := lastCall(t, notifications), (conflictCall{fileID: "f-1", inConflict: true, reason: ReasonForeignLock}); got != want {
		t.Fatalf("event = %+v, want %+v", got, want)
	}
	m.evaluateAll()
	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount = %d, want 1: no retry in conflict", got)
	}
}

func TestAPutFileWithAnEmptyOrOwnLockIdIsAFailedSaveThatLocksAgain(t *testing.T) {
	for name, current := range map[string]string{"empty": "", "own": lockValueFor("f-1")} {
		t.Run(name, func(t *testing.T) {
			m, client, clock, _ := failingRoom(t)
			client.queuePutConflicts("tok-a", wopiclientConflict(current))
			mustPutDocument(t, m, "doc")

			m.evaluateAll()
			if m.Conflict(testWopiSrc) {
				t.Fatal("Conflict() = true, want false")
			}
			m.mu.Lock()
			haveLock := m.rooms[testWopiSrc].haveLock
			m.mu.Unlock()
			if haveLock {
				t.Fatal("haveLock = true, want false after the 409")
			}
			locks := client.lockCount()

			clock.Advance(initialBackoff)
			m.evaluateAll()
			if got := client.putCount(); got != 2 {
				t.Fatalf("putCount = %d, want 2 (the retry)", got)
			}
			if got := client.lockCount(); got <= locks {
				t.Fatalf("lockCount = %d, want more than %d: the retry locks again", got, locks)
			}
			m.mu.Lock()
			dirty := m.rooms[testWopiSrc].dirty
			m.mu.Unlock()
			if dirty {
				t.Fatal("dirty = true, want the retry to have saved")
			}
		})
	}
}

func TestAPutFileThatFailsInEachWayIsAFailedSave(t *testing.T) {
	tests := []struct {
		name    string
		failure error
		reason  string
	}{
		{"404", errHost404, ReasonHostError},
		{"413", errHost413, ReasonTooLarge},
		{"503", errHost503, ReasonHostError},
		{"timeout", context.DeadlineExceeded, ReasonHostError},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			m, client, clock, _ := failingRoom(t)
			client.failNext(opPut, 1, tt.failure)
			mustPutDocument(t, m, "doc")

			m.evaluateAll()
			m.mu.Lock()
			rs := m.rooms[testWopiSrc]
			dirty, failReason, conflict := rs.dirty, rs.failReason, rs.conflict
			m.mu.Unlock()
			if !dirty || conflict || failReason != tt.reason {
				t.Fatalf("dirty %v, conflict %v, failReason %q, want a dirty room with reason %q", dirty, conflict, failReason, tt.reason)
			}

			clock.Advance(initialBackoff)
			m.evaluateAll()
			m.mu.Lock()
			dirty = rs.dirty
			m.mu.Unlock()
			if dirty {
				t.Fatal("dirty = true after the retry, want false")
			}
		})
	}
}

func TestATokenThatExpiresByTimeGivesWayToTheNextToken(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(5*time.Minute))
	observe(m, testWopiSrc, "f-1", "bob", "tok-b", true, clock.Now().Add(time.Hour))
	mustPutDocumentAs(t, m, testWopiSrc, "doc", "alice")
	clock.Advance(6 * time.Minute)

	m.evaluateAll()

	if got := client.lastPut(); got.token != "tok-b" {
		t.Fatalf("PutFile token = %q, want tok-b: the token of alice has expired", got.token)
	}
}

func TestATokenThatExpiresBetweenLockAndPutFileGivesWayToTheNextToken(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	observe(m, testWopiSrc, "f-1", "bob", "tok-b", true, clock.Now().Add(time.Hour))
	m.evaluateAll()
	mustPutDocumentAs(t, m, testWopiSrc, "doc", "alice")
	client.afterLock = func(token string) {
		if token == "tok-a" {
			client.reject("tok-a")
		}
	}

	m.evaluateAll()

	client.mu.Lock()
	var tokens []string
	for _, p := range client.putCalls {
		tokens = append(tokens, p.token)
	}
	client.mu.Unlock()
	if len(tokens) != 2 || tokens[0] != "tok-a" || tokens[1] != "tok-b" {
		t.Fatalf("PutFile tokens = %v, want [tok-a tok-b]", tokens)
	}
	m.mu.Lock()
	dirty := m.rooms[testWopiSrc].dirty
	m.mu.Unlock()
	if dirty {
		t.Fatal("dirty = true, want the second token to have saved")
	}
}

func TestAnUnlockThatFailsAtCloseStillDeletesTheRoom(t *testing.T) {
	m, client, clock, _ := failingRoom(t)
	m.OnJoin("f-1", "alice", true)
	m.evaluateAll()
	m.OnLeave("f-1", "alice", true)
	client.failNext(opUnlock, 1, errHost503)
	clock.Advance(closeGrace)

	m.evaluateAll()

	if got := client.unlockCount(); got != 1 {
		t.Fatalf("unlockCount = %d, want 1", got)
	}
	m.mu.Lock()
	_, exists := m.rooms[testWopiSrc]
	m.mu.Unlock()
	if exists {
		t.Fatal("the room still exists, want it deleted after the failed Unlock")
	}
}

func TestAnUnlockAndRelockThatFailsKeepsTheKeepDecision(t *testing.T) {
	m, client, _, _ := failingRoom(t)
	client.queueLockConflicts("tok-a", wopiclientConflict("other-editor"))
	mustPutDocument(t, m, "doc")
	m.evaluateAll()
	if !m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = false, want true before the resolve")
	}
	client.failNext(opRelock, 1, errHost503)

	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatalf("ResolveConflict(keep) error = %v", err)
	}
	m.evaluateAll()

	if m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = true, want false: a failed relock is not a new conflict")
	}
	client.mu.Lock()
	relocks := append([]relockCall(nil), client.relockCalls...)
	client.mu.Unlock()
	if len(relocks) != 2 || relocks[0].oldLock != "other-editor" || relocks[1].oldLock != "other-editor" {
		t.Fatalf("relock calls = %+v, want two calls against the foreign lock", relocks)
	}
	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount = %d, want 1: the second relock worked", got)
	}
}
