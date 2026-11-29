package room

import (
	"context"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/hostadapter"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

const testWopiSrc = "https://drive.example/wopi/files/f-1"

func observe(m *Manager, wopiSrc, fileID, userID, token string, canWrite bool, expiresAt time.Time) {
	m.Observe(session.Claims{
		FileID:      fileID,
		WOPISrc:     wopiSrc,
		UserID:      userID,
		UserName:    userID,
		CanWrite:    canWrite,
		AccessToken: token,
		ExpiresAt:   expiresAt,
	})
}

func newTestManager(client Client, clock Clock, opts ...Option) *Manager {
	return NewManager(client, Config{MaxDocumentBytes: 50 * 1024 * 1024}, clock, opts...)
}

// TestSaveThrottleTable drives the save schedule: dirty at t=0 saves at
// t=0; continuous edits save no earlier than the
// 60s ServerSaveInterval throttle; a quiet room flushes early, at 30s
// since its last PutDocument; no edits at all makes no PutFile call.
func TestSaveThrottleTable(t *testing.T) {
	t.Run("no changes makes no PutFile call", checkThrottleNoChanges)

	t.Run("first PutDocument saves immediately", checkThrottleFirstSave)

	t.Run("continuous edits still save at the 60s throttle boundary", checkThrottleContinuousEdits)

	t.Run("a quiet room flushes at the 30s idle window, before the 60s cap", checkThrottleQuietRoom)
}

func checkThrottleNoChanges(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))

	m.evaluateAll()

	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount = %d, want 0: nothing was ever posted to save", got)
	}
	// A writable session alone, with no PutDocument at all, still
	// earns an eager lock acquisition.
	if got := client.lockCount(); got != 1 {
		t.Fatalf("lockCount = %d, want 1 (eager lock acquisition)", got)
	}
}

func checkThrottleFirstSave(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))

	if err := m.PutDocument(testWopiSrc, []byte("document-1"), fileapi.DocumentMeta{UserID: "alice"}); err != nil {
		t.Fatalf("PutDocument() error = %v", err)
	}
	m.evaluateAll()

	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount = %d, want 1 (t=0 first save)", got)
	}
	if got := client.lastPut(); string(got.body) != "document-1" || got.token != "tok-a" {
		t.Fatalf("last PutFile = %+v, want body document-1 token tok-a", got)
	}
}

func checkThrottleContinuousEdits(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))

	mustPutDocument(t, m, "document-0")
	m.evaluateAll()
	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount after first save = %d, want 1", got)
	}

	// The client's own throttle is 10s (hostadapter.ClientSaveInterval);
	// mirror that cadence here so the room never goes quiet. A
	// continuously edited room must still reach the host within 60s, so
	// the 60s ServerSaveInterval throttle must be the only gate, not an
	// idle window that these steady edits would keep pushing out.
	for range 6 {
		clock.Advance(10 * time.Second)
		mustPutDocument(t, m, "document-edit")
		m.evaluateAll()
		if clock.Now().Sub(time.Unix(0, 0)) < hostadapter.ServerSaveInterval {
			if got := client.putCount(); got != 1 {
				t.Fatalf("putCount at t=%s = %d, want still 1 (throttled)", clock.Now(), got)
			}
		}
	}

	// t is now +60s, with an edit landing right on the throttle
	// boundary: the save must fire anyway.
	if got := client.putCount(); got != 2 {
		t.Fatalf("putCount at +60s with continuous edits = %d, want 2: the 60s throttle is the only gate", got)
	}
}

func checkThrottleQuietRoom(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))

	mustPutDocument(t, m, "document-0")
	m.evaluateAll()
	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount after first save = %d, want 1", got)
	}

	clock.Advance(5 * time.Second)
	mustPutDocument(t, m, "document-1") // the last edit before the user goes quiet
	m.evaluateAll()
	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount right after the last edit = %d, want still 1", got)
	}

	clock.Advance(idleFlushInterval - time.Second)
	m.evaluateAll()
	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount just before the idle window closes = %d, want still 1", got)
	}

	clock.Advance(time.Second) // now 30s of quiet since the last PutDocument, at t=+35s (<60s)
	m.evaluateAll()
	if got := client.putCount(); got != 2 {
		t.Fatalf("putCount after the idle flush = %d, want 2 (the idle-window case)", got)
	}
}

func mustPutDocument(t *testing.T, m *Manager, document string) {
	t.Helper()
	mustPutDocumentAs(t, m, testWopiSrc, document, "alice")
}

// TestTokenLadderFallsBackOnRejection covers the token ladder's choice:
// the most recent writer's token first, and any other tracked,
// unexpired, write-capable token on a 403.
func TestTokenLadderFallsBackOnRejection(t *testing.T) {
	client := newFakeClient()
	client.reject("tok-alice")
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)

	observe(m, testWopiSrc, "f-1", "alice", "tok-alice", true, clock.Now().Add(time.Hour))
	observe(m, testWopiSrc, "f-1", "bob", "tok-bob", true, clock.Now().Add(time.Hour))
	mustPutDocumentAs(t, m, testWopiSrc, "document-1", "alice")

	m.evaluateAll()

	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount = %d, want 1", got)
	}
	if got := client.lastPut(); got.token != "tok-bob" {
		t.Fatalf("save token = %q, want the fallback tok-bob", got.token)
	}
}

func mustPutDocumentAs(t *testing.T, m *Manager, wopiSrc, document, userID string) {
	t.Helper()
	if err := m.PutDocument(wopiSrc, []byte(document), fileapi.DocumentMeta{UserID: userID}); err != nil {
		t.Fatalf("PutDocument() error = %v", err)
	}
}

// TestAllTokensFailBacksOffAndPersistsAfterRoomEmpties covers the case
// where no tracked token works: the Manager keeps the document and keeps
// retrying with a doubling backoff, and that retry survives the
// last relay member leaving (OnLeave(roomEmpty=true)).
func TestAllTokensFailBacksOffAndPersistsAfterRoomEmpties(t *testing.T) {
	client := newFakeClient()
	client.reject("tok-alice")
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)

	observe(m, testWopiSrc, "f-1", "alice", "tok-alice", true, clock.Now().Add(time.Hour))
	mustPutDocumentAs(t, m, testWopiSrc, "document-1", "alice")

	m.evaluateAll() // first attempt fails: backoff = 1s, nextRetryAt = t0+1s
	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount after the failing save = %d, want 0", got)
	}

	m.OnJoin("f-1", "alice", true)
	m.OnLeave("f-1", "alice", true) // roomEmpty: schedules the close grace

	// Still within the 1s backoff: no retry yet.
	m.evaluateAll()
	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount before backoff elapses = %d, want 0", got)
	}

	clock.Advance(time.Second) // backoff elapses, but the close grace (10s) has not
	m.evaluateAll()
	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount = %d, want 0 (still rejected)", got)
	}
	if _, ok := m.GetDocument(testWopiSrc); !ok {
		t.Fatal("GetDocument = not found, want the document retained across the failed retries")
	}

	// Advance well past the close grace too: the room must still not be
	// dropped while it is dirty and unsaved, even after the last client
	// leaves.
	clock.Advance(time.Minute)
	m.evaluateAll()
	if _, ok := m.GetDocument(testWopiSrc); !ok {
		t.Fatal("GetDocument = not found, want the document retained: a failed close must not discard unsaved work")
	}
}

// TestRoomCloseFlushesAndUnlocksAfterGrace covers the close-grace flow:
// the final flush and unlock fire closeGrace after the last member leaves,
// and a rejoin inside that window cancels the close.
func TestRoomCloseFlushesAndUnlocksAfterGrace(t *testing.T) {
	t.Run("closes after the grace", func(t *testing.T) {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		m := newTestManager(client, clock)
		observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
		mustPutDocumentAs(t, m, testWopiSrc, "document-1", "alice")
		m.evaluateAll()
		if got := client.putCount(); got != 1 {
			t.Fatalf("putCount after the initial save = %d, want 1", got)
		}

		m.OnJoin("f-1", "alice", true)
		m.OnLeave("f-1", "alice", true)

		clock.Advance(closeGrace - time.Second)
		m.evaluateAll()
		if got := client.unlockCount(); got != 0 {
			t.Fatalf("unlockCount before the grace elapses = %d, want 0", got)
		}

		clock.Advance(time.Second)
		m.evaluateAll()
		if got := client.unlockCount(); got != 1 {
			t.Fatalf("unlockCount after the grace = %d, want 1", got)
		}
		if _, ok := m.GetDocument(testWopiSrc); ok {
			t.Fatal("GetDocument = found, want the room gone after close")
		}
	})

	t.Run("a rejoin within the grace cancels the close", func(t *testing.T) {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		m := newTestManager(client, clock)
		observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
		mustPutDocumentAs(t, m, testWopiSrc, "document-1", "alice")
		m.evaluateAll()

		m.OnJoin("f-1", "alice", true)
		m.OnLeave("f-1", "alice", true)

		clock.Advance(closeGrace / 2)
		m.OnJoin("f-1", "alice", true) // reconnect before the grace elapses

		clock.Advance(closeGrace)
		m.evaluateAll()

		if got := client.unlockCount(); got != 0 {
			t.Fatalf("unlockCount = %d, want 0: the rejoin should have canceled the close", got)
		}
		if _, ok := m.GetDocument(testWopiSrc); !ok {
			t.Fatal("GetDocument = not found, want the room still open after the canceled close")
		}
	})
}

// TestShutdownFlushesDirtyRooms covers Shutdown making a best-effort
// flush of every dirty room within its deadline.
func TestShutdownFlushesDirtyRooms(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	mustPutDocumentAs(t, m, testWopiSrc, "document-1", "alice")

	// No Start(), no evaluateAll(): the room is dirty and has never been
	// saved. Shutdown must flush it on its own.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := m.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}

	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount after Shutdown = %d, want 1", got)
	}
	m.mu.Lock()
	dirty := m.rooms[testWopiSrc].dirty
	m.mu.Unlock()
	if dirty {
		t.Fatal("room still dirty after Shutdown flushed it")
	}
}

// TestStartStopBackgroundLoop is a light integration check of Start and
// Shutdown running the real background loop (a short poll interval so
// the test does not depend on the production 2s cadence): a save that
// nothing calls evaluateAll for still lands, driven by the loop's own
// ticker.
func TestStartStopBackgroundLoop(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := NewManager(client, Config{}, clock, WithPollInterval(5*time.Millisecond))
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	m.Start()

	if err := m.PutDocument(testWopiSrc, []byte("document-1"), fileapi.DocumentMeta{UserID: "alice"}); err != nil {
		t.Fatalf("PutDocument() error = %v", err)
	}

	deadline := time.After(2 * time.Second)
	for client.putCount() == 0 {
		select {
		case <-deadline:
			t.Fatal("timed out waiting for the background loop to save")
		case <-time.After(time.Millisecond):
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := m.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}
}

// TestByFileIDAliasing covers the case where two WOPISrc values for the same fileID that differ
// by one final "/" must converge on one roomState, not each get
// their own, competing one that steals the other's m.byFileID entry.
func TestByFileIDAliasing(t *testing.T) {
	const wopiSrc1 = "https://drive.example/wopi/files/f-1"
	const wopiSrc2 = "https://drive.example/wopi/files/f-1/"

	t.Run("two spellings converge on one room", func(t *testing.T) {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		m := newTestManager(client, clock)

		observe(m, wopiSrc1, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
		observe(m, wopiSrc2, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))

		m.mu.Lock()
		rs1, rs2 := m.rooms[wopiSrc1], m.rooms[wopiSrc2]
		m.mu.Unlock()
		if rs1 == nil || rs2 == nil || rs1 != rs2 {
			t.Fatalf("m.rooms[wopiSrc1] = %p, m.rooms[wopiSrc2] = %p, want the same room aliased under both spellings", rs1, rs2)
		}

		// A join delivered under the fileID (as the relay always does)
		// must be visible, and later balanced, no matter which spelling's
		// map entry a test happens to read it back through, since both
		// point at the one shared room.
		m.OnJoin("f-1", "alice", true)
		m.mu.Lock()
		live := m.rooms[wopiSrc2].liveUserCount
		m.mu.Unlock()
		if live != 1 {
			t.Fatalf("liveUserCount read via the second spelling = %d, want 1", live)
		}

		m.OnLeave("f-1", "alice", true)
		m.mu.Lock()
		live = m.rooms[wopiSrc1].liveUserCount
		m.mu.Unlock()
		if live != 0 {
			t.Fatalf("liveUserCount read via the first spelling = %d, want 0: the join and the leave shared one counter", live)
		}
	})

	t.Run("closing the room removes every alias key", func(t *testing.T) {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		m := newTestManager(client, clock)

		observe(m, wopiSrc1, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
		observe(m, wopiSrc2, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
		mustPutDocumentAs(t, m, wopiSrc1, "document-1", "alice")
		m.evaluateAll()

		m.OnJoin("f-1", "alice", true)
		m.OnLeave("f-1", "alice", true) // roomEmpty: schedules the close grace

		clock.Advance(closeGrace)
		m.evaluateAll()

		m.mu.Lock()
		_, ok1 := m.rooms[wopiSrc1]
		_, ok2 := m.rooms[wopiSrc2]
		_, okFile := m.byFileID["f-1"]
		m.mu.Unlock()
		if ok1 || ok2 {
			t.Fatalf("m.rooms after close: wopiSrc1 present=%v wopiSrc2 present=%v, want both gone", ok1, ok2)
		}
		if okFile {
			t.Fatal("m.byFileID[f-1] still present after close, want it gone")
		}
	})

	t.Run("the byFileID delete guard leaves a newer room's entry alone", func(t *testing.T) {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		m := newTestManager(client, clock)

		m.mu.Lock()
		stale := m.roomLocked(wopiSrc1, "f-1")
		// Simulate a fresh room having already taken over the fileID
		// index entry (e.g. gcRoom read its snapshot before a concurrent
		// close-and-reopen ran) before stale's own delete runs.
		fresh := &roomState{wopiSrc: wopiSrc2, wopiSrcs: map[string]struct{}{wopiSrc2: {}}, fileID: "f-1"}
		m.byFileID["f-1"] = fresh
		m.deleteRoomLocked(stale)
		cur, ok := m.byFileID["f-1"]
		m.mu.Unlock()

		if !ok || cur != fresh {
			t.Fatalf("m.byFileID[f-1] = %v (present=%v), want it still pointing at the newer room, untouched by the stale room's delete", cur, ok)
		}
	})
}

// TestWithTimingsShortensTheSaveSchedule covers the override that the fake host mode of the
// browser tests uses: a second save and the final save wait for the short values.
func TestWithTimingsShortensTheSaveSchedule(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock, WithTimings(Timings{SaveInterval: 2 * time.Second, IdleFlush: time.Hour, CloseGrace: time.Second}))
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	mustPutDocumentAs(t, m, testWopiSrc, "document-1", "alice")
	m.evaluateAll()
	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount after the first save = %d, want 1", got)
	}

	mustPutDocumentAs(t, m, testWopiSrc, "document-2", "alice")
	clock.Advance(time.Second)
	m.evaluateAll()
	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount before the interval = %d, want 1", got)
	}
	clock.Advance(2 * time.Second)
	m.evaluateAll()
	if got := client.putCount(); got != 2 {
		t.Fatalf("putCount after the interval = %d, want 2 (the default interval is 60 s)", got)
	}

	m.OnJoin("f-1", "alice", true)
	mustPutDocumentAs(t, m, testWopiSrc, "document-3", "alice")
	m.OnLeave("f-1", "alice", true)
	clock.Advance(1100 * time.Millisecond)
	m.evaluateAll()
	if got := client.unlockCount(); got != 1 {
		t.Fatalf("unlockCount after the short grace = %d, want 1 (the default grace is 10 s)", got)
	}
}

func TestRoomRefusesAnotherWOPISrcOfTheFile(t *testing.T) {
	const first = "https://drive.example/api/v1.0/wopi/files/f-1"
	const other = "https://drive.example/other/wopi/files/f-1"
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	exp := clock.Now().Add(time.Hour)
	observe(m, first, "f-1", "alice", "tok-a", true, exp)

	claims := session.Claims{FileID: "f-1", WOPISrc: other, UserID: "mallory", AccessToken: "tok-m", CanWrite: true, ExpiresAt: exp}
	if m.AllowsWOPISrc(claims) {
		t.Error("AllowsWOPISrc() = true for another WOPISrc of the file")
	}
	if got := m.Admit(claims); got != fileapi.RefusedWOPISrc {
		t.Errorf("Admit() = %v for another WOPISrc of the file, want RefusedWOPISrc", got)
	}

	m.mu.Lock()
	rs, aliased := m.rooms[other]
	_, hasToken := m.rooms[first].tokens["mallory"]
	m.mu.Unlock()
	if aliased || rs != nil || hasToken {
		t.Errorf("another WOPISrc changed the room: aliased %v, token %v", aliased, hasToken)
	}

	claims.WOPISrc = first + "/"
	if !m.AllowsWOPISrc(claims) {
		t.Error("AllowsWOPISrc() = false for the WOPISrc with a final slash")
	}
	if !m.AllowsWOPISrc(session.Claims{FileID: "f-2", WOPISrc: other}) {
		t.Error("AllowsWOPISrc() = false for a file with no room")
	}
}

func TestPutDocumentRefusesAWOPISrcOfAnotherRoom(t *testing.T) {
	m := newTestManager(nil, SystemClock)
	observe(m, testWopiSrc, "f-1", "alice", "tok", true, time.Now().Add(time.Hour))

	other := "https://drive.example/other/wopi/files/f-1"
	err := m.PutDocument(other, []byte("doc"), fileapi.DocumentMeta{UserID: "mallory", FileID: "f-1"})
	if err != fileapi.ErrWOPISrcMismatch {
		t.Fatalf("PutDocument() error = %v, want ErrWOPISrcMismatch", err)
	}
	m.mu.Lock()
	_, created := m.rooms[other]
	bound := m.byFileID["f-1"].wopiSrc
	m.mu.Unlock()
	if created || bound != testWopiSrc {
		t.Fatalf("room created = %v, bound WOPISrc = %q, want false and %q", created, bound, testWopiSrc)
	}
	if err := m.PutDocument(testWopiSrc+"/", []byte("doc"), fileapi.DocumentMeta{UserID: "alice", FileID: "f-1"}); err != nil {
		t.Fatalf("PutDocument() with a final slash error = %v", err)
	}
}

func TestAdmitReturnsTheReasonOfTheRefusal(t *testing.T) {
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(newFakeClient(), clock)
	exp := clock.Now().Add(time.Hour)
	if got := m.Admit(docsClaims(testWopiSrc, "f-1", editors.Docs)); got != fileapi.Admitted {
		t.Fatalf("first session = %v, want Admitted", got)
	}
	if got := m.Admit(docsClaims(testWopiSrc, "f-1", "md")); got != fileapi.RefusedEditor {
		t.Errorf("another editor = %v, want RefusedEditor", got)
	}
	if got := m.Admit(docsClaims(testWopiSrc, "f-1", "")); got != fileapi.RefusedEditor {
		t.Errorf("no editor in a room with a Packer = %v, want RefusedEditor", got)
	}
	other := docsClaims("https://drive.example/other/wopi/files/f-1", "f-1", editors.Docs)
	other.ExpiresAt = exp
	if got := m.Admit(other); got != fileapi.RefusedWOPISrc {
		t.Errorf("another WOPISrc = %v, want RefusedWOPISrc", got)
	}
}
