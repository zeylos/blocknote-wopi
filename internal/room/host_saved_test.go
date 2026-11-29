package room

import (
	"sync"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

type savedCalls struct {
	mu    sync.Mutex
	calls []savedCall
}

type savedCall struct {
	fileID string
	saved  SavedVersion
}

func (s *savedCalls) record(fileID string, saved SavedVersion) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, savedCall{fileID, saved})
}

func (s *savedCalls) snapshot() []savedCall {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]savedCall(nil), s.calls...)
}

func putMeta(t *testing.T, m *Manager, document string, meta fileapi.DocumentMeta) {
	t.Helper()
	meta.UserID = "alice"
	if err := m.PutDocument(testWopiSrc, []byte(document), meta); err != nil {
		t.Fatalf("PutDocument() error = %v", err)
	}
}

func TestSaveOfAFullPushTellsTheHostVersionWithThePositionAndTheInstance(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	var saved savedCalls
	m := newTestManager(client, clock, WithOnHostSaved(saved.record))
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))

	putMeta(t, m, "doc", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 7, Full: true})
	m.evaluateAll()

	want := []savedCall{{"f-1", SavedVersion{Version: "1", Epoch: "e1", Instance: "i1", Pos: 7}}}
	if got := saved.snapshot(); len(got) != 1 || got[0] != want[0] {
		t.Fatalf("calls = %+v, want %+v", got, want)
	}
}

func TestSaveOfAPushWithoutFullTellsNothing(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	var saved savedCalls
	m := newTestManager(client, clock, WithOnHostSaved(saved.record))
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))

	putMeta(t, m, "doc", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 7})
	m.evaluateAll()

	if client.putCount() != 1 {
		t.Fatalf("putCount = %d, want 1", client.putCount())
	}
	if got := saved.snapshot(); len(got) != 0 {
		t.Fatalf("calls = %+v, want none", got)
	}
}

func TestFailedSaveTellsNothing(t *testing.T) {
	client := newFakeClient()
	client.failNext(opPut, 1, errHost503)
	clock := newFakeClock(time.Unix(0, 0))
	var saved savedCalls
	m := newTestManager(client, clock, WithOnHostSaved(saved.record))
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))

	putMeta(t, m, "doc", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 7, Full: true})
	m.evaluateAll()

	if got := saved.snapshot(); len(got) != 0 {
		t.Fatalf("calls = %+v, want none after a failed PutFile", got)
	}
}

// A newer push can arrive while PutFile runs. The event of the save must keep the data of the document that PutFile wrote.
func TestNewerPushDuringTheSaveDoesNotChangeTheEventOfTheOlderSave(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	var saved savedCalls
	m := newTestManager(client, clock, WithOnHostSaved(saved.record))
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	locks := 0
	client.afterLock = func(string) {
		// The first Lock is the eager lock of the pass. The second one comes just before PutFile.
		if locks++; locks != 2 {
			return
		}
		putMeta(t, m, "doc 2", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 20})
	}

	putMeta(t, m, "doc 1", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 10, Full: true})
	m.evaluateAll()

	got := saved.snapshot()
	if len(got) != 1 || got[0].saved.Pos != 10 || got[0].saved.Version != "1" {
		t.Fatalf("calls = %+v, want one event with pos 10 and version 1", got)
	}
	if string(client.lastPut().body) != "doc 1" {
		t.Fatalf("PutFile wrote %q, want doc 1", client.lastPut().body)
	}
	info, ok := m.Document(testWopiSrc)
	if !ok || info.Pos != 20 || !info.Dirty {
		t.Fatalf("Document() = %+v, %v, want the newer dirty document at pos 20", info, ok)
	}

	clock.Advance(2 * time.Minute)
	m.evaluateAll()
	if got := saved.snapshot(); len(got) != 1 {
		t.Fatalf("the save of the newer push without full gave %+v, want no new event", got)
	}
}

func TestDocumentTellsWhatTheManagerHolds(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock)
	if _, ok := m.Document(testWopiSrc); ok {
		t.Fatal("Document() found a room that does not exist")
	}
	observe(m, testWopiSrc, "f-1", "alice", "tok-a", true, clock.Now().Add(time.Hour))
	if _, ok := m.Document(testWopiSrc); ok {
		t.Fatal("Document() found a document in a room with no push")
	}

	putMeta(t, m, "doc", fileapi.DocumentMeta{Epoch: "e1", Instance: "i1", Pos: 7})
	want := DocumentInfo{Epoch: "e1", Instance: "i1", Pos: 7, Dirty: true}
	if got, ok := m.Document(testWopiSrc); !ok || got != want {
		t.Fatalf("Document() = %+v, %v, want %+v", got, ok, want)
	}

	m.evaluateAll()
	want.Dirty = false
	if got, _ := m.Document(testWopiSrc); got != want {
		t.Fatalf("after the save Document() = %+v, want %+v", got, want)
	}

	m.mu.Lock()
	m.rooms[testWopiSrc].conflict = true
	m.rooms[testWopiSrc].reloading = true
	m.mu.Unlock()
	want.Conflict, want.Reloading = true, true
	if got, _ := m.Document(testWopiSrc); got != want {
		t.Fatalf("in conflict Document() = %+v, want %+v", got, want)
	}
}
