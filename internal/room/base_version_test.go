package room

import (
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

func baseRoom(t *testing.T) (*Manager, *fakeClient, *fakeClock) {
	t.Helper()
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	return m, client, clock
}

func putEpoch(t *testing.T, m *Manager, doc, epoch string) {
	t.Helper()
	if err := m.PutDocument(testWopiSrc, []byte(doc), fileapi.DocumentMeta{UserID: "alice", Epoch: epoch}); err != nil {
		t.Fatalf("PutDocument() error = %v", err)
	}
}

func TestFirstSaveEntersConflictWhenTheHostFileChangedAfterTheLoad(t *testing.T) {
	m, client, _ := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	client.hostChanges()
	putEpoch(t, m, "doc", "e1")
	m.evaluateAll()

	if !m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = false, want true")
	}
	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount = %d, want 0", got)
	}
}

func TestFirstSaveWritesWhenTheHostFileIsUnchanged(t *testing.T) {
	m, client, _ := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	putEpoch(t, m, "doc", "e1")
	m.evaluateAll()

	if m.Conflict(testWopiSrc) || client.putCount() != 1 {
		t.Fatalf("conflict %v, putCount %d, want no conflict and 1 put", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestANewEpochTakesANewBaseVersion(t *testing.T) {
	m, client, _ := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	v := client.hostChanges()
	m.NoteHostLoad(testWopiSrc, "e2", v)
	putEpoch(t, m, "doc", "e2")
	m.evaluateAll()

	if m.Conflict(testWopiSrc) || client.putCount() != 1 {
		t.Fatalf("conflict %v, putCount %d, want no conflict and 1 put", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestABaseOfAnOlderEpochDoesNotStartAFalseConflict(t *testing.T) {
	m, client, _ := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	putEpoch(t, m, "doc", "e2")
	m.evaluateAll()

	if m.Conflict(testWopiSrc) || client.putCount() != 1 {
		t.Fatalf("conflict %v, putCount %d, want the document saved", m.Conflict(testWopiSrc), client.putCount())
	}
}

// The first save of e1 fails. The users leave and return. The seeder of e2 loads
// the retained document, so no host load moves the base. The host file changes
// meanwhile. The first save of e2 must still compare the host version.
func TestARetainedLoadMovesTheBaseToTheNewEpoch(t *testing.T) {
	m, client, clock := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	client.mu.Lock()
	client.genericFailTokens["tok-a"] = true
	client.mu.Unlock()
	putEpoch(t, m, "doc1", "e1")
	m.evaluateAll()

	client.hostChanges()
	m.NoteRetainedLoad(testWopiSrc, "e2")
	putEpoch(t, m, "doc2 seeded from the retained doc1", "e2")
	client.mu.Lock()
	delete(client.genericFailTokens, "tok-a")
	client.mu.Unlock()
	clock.Advance(10 * time.Minute)
	m.evaluateAll()

	// The failed save of e1 counts as one call. The save of e2 must not add one.
	if !m.Conflict(testWopiSrc) || client.putCount() != 1 {
		t.Fatalf("conflict %v, putCount %d, want a conflict and no write of e2", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestARetainedLoadWithAnUnchangedHostFileSaves(t *testing.T) {
	m, client, clock := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	client.mu.Lock()
	client.genericFailTokens["tok-a"] = true
	client.mu.Unlock()
	putEpoch(t, m, "doc1", "e1")
	m.evaluateAll()

	m.NoteRetainedLoad(testWopiSrc, "e2")
	putEpoch(t, m, "doc2", "e2")
	client.mu.Lock()
	delete(client.genericFailTokens, "tok-a")
	client.mu.Unlock()
	clock.Advance(10 * time.Minute)
	m.evaluateAll()

	if m.Conflict(testWopiSrc) || client.putCount() != 2 || string(client.lastPut().body) != "doc2" {
		t.Fatalf("conflict %v, putCount %d, want doc2 saved after the failed save of e1", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestARetainedLoadWithNoBaseSetsNone(t *testing.T) {
	m, client, _ := baseRoom(t)
	m.NoteRetainedLoad(testWopiSrc, "e2")
	client.hostChanges()
	putEpoch(t, m, "doc", "e2")
	m.evaluateAll()

	if m.Conflict(testWopiSrc) || client.putCount() != 1 {
		t.Fatalf("conflict %v, putCount %d, want the old behaviour", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestAHostWithNoVersionKeepsTheOldBehaviour(t *testing.T) {
	m, client, _ := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	m.NoteHostLoad(testWopiSrc, "e1", "")
	client.hostChanges()
	putEpoch(t, m, "doc", "e1")
	m.evaluateAll()

	if m.Conflict(testWopiSrc) || client.putCount() != 1 {
		t.Fatalf("conflict %v, putCount %d, want the old behaviour", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestKeepAfterABaseConflictWritesAndDoesNotCheckAgain(t *testing.T) {
	m, client, clock := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	client.hostChanges()
	putEpoch(t, m, "doc", "e1")
	m.evaluateAll()
	if !m.Conflict(testWopiSrc) {
		t.Fatal("Conflict() = false, want true")
	}

	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatal(err)
	}
	clock.Advance(time.Second)
	m.evaluateAll()
	if m.Conflict(testWopiSrc) || client.putCount() != 1 || string(client.lastPut().body) != "doc" {
		t.Fatalf("conflict %v, putCount %d, want the document saved", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestReloadAfterABaseConflictDropsTheDocumentAndTheBase(t *testing.T) {
	m, client, clock := baseRoom(t)
	m.NoteHostLoad(testWopiSrc, "e1", "0")
	v := client.hostChanges()
	putEpoch(t, m, "doc", "e1")
	m.evaluateAll()
	if err := m.ResolveConflict(testWopiSrc, false); err != nil {
		t.Fatal(err)
	}
	if _, ok := m.GetDocument(testWopiSrc); ok {
		t.Fatal("the document is still retained after reload")
	}

	m.NoteHostLoad(testWopiSrc, "e2", v)
	putEpoch(t, m, "doc2", "e2")
	clock.Advance(time.Minute)
	m.evaluateAll()
	if m.Conflict(testWopiSrc) || client.putCount() != 1 {
		t.Fatalf("conflict %v, putCount %d, want the new epoch saved", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestNoteHostLoadForAnUnknownRoomIsIgnored(t *testing.T) {
	m, _, _ := baseRoom(t)
	m.mu.Lock()
	rooms := len(m.rooms)
	m.mu.Unlock()
	m.NoteHostLoad("http://other/files/x", "e1", "7")
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.rooms) != rooms {
		t.Fatalf("rooms = %d, want %d: NoteHostLoad must not make a room", len(m.rooms), rooms)
	}
}
