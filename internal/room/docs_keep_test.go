package room

import (
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

// docsRoomChangedByHost saves once, lets another program change the host file, and edits the page again.
func docsRoomChangedByHost(t *testing.T) (*Manager, *fakeClient, *fakeClock, docsfile.Asset) {
	t.Helper()
	return docsRoomChangedByHostWithLock(t, "")
}

// docsRoomChangedByHostWithLock is docsRoomChangedByHost for a host that holds the lock hostLock when the room finds the change.
func docsRoomChangedByHostWithLock(t *testing.T, hostLock string) (*Manager, *fakeClient, *fakeClock, docsfile.Asset) {
	t.Helper()
	client := newFakeClient()
	img := pngAsset(10)
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(10*time.Hour))
	m.OnJoin("f-1", "alice", true)
	store := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs))
	store.Merge(nil)
	if _, err := store.Add(img, 1<<20); err != nil {
		t.Fatal(err)
	}
	mustPutDocument(t, m, docWith(img.ID))
	m.evaluateAll()
	if client.putCount() != 1 {
		t.Fatalf("putCount = %d, want 1", client.putCount())
	}
	client.hostFile = client.lastPut().body
	client.hostChanges()
	client.hostLock = hostLock
	clock.Advance(2 * time.Minute)
	mustPutDocument(t, m, docWith(img.ID)+" ")
	m.evaluateAll()
	if !m.Conflict(testWopiSrc) || client.putCount() != 1 {
		t.Fatalf("conflict %v, putCount %d, want a conflict and no write", m.Conflict(testWopiSrc), client.putCount())
	}
	return m, client, clock, img
}

func TestDocsKeepWithAnUnloadedStoreWritesOnce(t *testing.T) {
	m, client, _, img := docsRoomChangedByHost(t)
	m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)).Reset()
	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatal(err)
	}
	m.evaluateAll()
	if m.Conflict(testWopiSrc) || client.putCount() != 2 {
		t.Fatalf("conflict %v, putCount %d, want no conflict and 2 puts", m.Conflict(testWopiSrc), client.putCount())
	}
	doc := unpack(t, client.lastPut().body)
	if string(doc.JSON) != docWith(img.ID)+" " || len(doc.Assets) != 1 || doc.Assets[0].ID != img.ID {
		t.Fatalf("saved archive = %q with %d assets, want the text and the image of the page", doc.JSON, len(doc.Assets))
	}
}

func TestDocsKeepTakesOverTheForeignLockThatTheConflictRecorded(t *testing.T) {
	m, client, _, img := docsRoomChangedByHostWithLock(t, "carol")
	if got := m.ConflictReason(testWopiSrc); got != ReasonForeignLock {
		t.Fatalf("reason = %q, want %q", got, ReasonForeignLock)
	}
	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatal(err)
	}
	m.evaluateAll()
	if m.Conflict(testWopiSrc) || client.putCount() != 2 || len(client.relockCalls) != 1 {
		t.Fatalf("conflict %v, putCount %d, relocks %d, want no conflict, 2 PutFile calls and 1 relock", m.Conflict(testWopiSrc), client.putCount(), len(client.relockCalls))
	}
	doc := unpack(t, client.lastPut().body)
	if string(doc.JSON) != docWith(img.ID)+" " || len(doc.Assets) != 1 {
		t.Fatalf("saved archive = %q with %d assets, want the text and the image of the page", doc.JSON, len(doc.Assets))
	}
}

func TestDocsKeepDoesNotTakeOverAForeignLockThatTheConflictDidNotRecord(t *testing.T) {
	m, client, _, _ := docsRoomChangedByHost(t)
	client.queueLockConflicts("tok-a", wopiclient.ErrLockConflict{CurrentLock: "carol"})
	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatal(err)
	}
	m.evaluateAll()
	if !m.Conflict(testWopiSrc) || m.ConflictReason(testWopiSrc) != ReasonForeignLock || client.putCount() != 1 || len(client.relockCalls) != 0 {
		t.Fatalf("conflict %v, reason %q, putCount %d, relocks %d, want a new foreign-lock conflict, no write and no relock",
			m.Conflict(testWopiSrc), m.ConflictReason(testWopiSrc), client.putCount(), len(client.relockCalls))
	}
}

func TestDocsKeepThenASecondChangeOfTheHostEntersConflict(t *testing.T) {
	m, client, clock, img := docsRoomChangedByHost(t)
	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatal(err)
	}
	m.evaluateAll()
	if m.Conflict(testWopiSrc) || client.putCount() != 2 {
		t.Fatalf("conflict %v, putCount %d, want no conflict and 2 puts", m.Conflict(testWopiSrc), client.putCount())
	}
	client.hostChanges()
	clock.Advance(2 * time.Minute)
	mustPutDocument(t, m, docWith(img.ID)+"  ")
	m.evaluateAll()
	if !m.Conflict(testWopiSrc) || client.putCount() != 2 {
		t.Fatalf("conflict %v, putCount %d, want a new conflict and no write", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestDocsReloadWritesNothingAndDropsTheConflict(t *testing.T) {
	m, client, _, _ := docsRoomChangedByHost(t)
	m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)).Reset()
	if err := m.ResolveConflict(testWopiSrc, false); err != nil {
		t.Fatal(err)
	}
	m.evaluateAll()
	if m.Conflict(testWopiSrc) || client.putCount() != 1 {
		t.Fatalf("conflict %v, putCount %d, want no conflict and no new write", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestKeepOfAnMdRoomWritesOnceAndASecondChangeEntersConflict(t *testing.T) {
	m, client, clock := saveFirstThenChangeHost(t)
	m.evaluateAll()
	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatal(err)
	}
	m.evaluateAll()
	if m.Conflict(testWopiSrc) || client.putCount() != 2 || string(client.lastPut().body) != "doc2" {
		t.Fatalf("conflict %v, putCount %d, want no conflict and the page text written once", m.Conflict(testWopiSrc), client.putCount())
	}
	client.hostChanges()
	putEpoch(t, m, "doc3", "e1")
	clock.Advance(idleFlushInterval)
	m.evaluateAll()
	if !m.Conflict(testWopiSrc) || client.putCount() != 2 {
		t.Fatalf("conflict %v, putCount %d, want a new conflict and no write", m.Conflict(testWopiSrc), client.putCount())
	}
}

func TestDocsKeepWhenTheFirstSaveAfterItFailsOnce(t *testing.T) {
	m, client, clock, _ := docsRoomChangedByHost(t)
	m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)).Reset()
	client.failNext(opPut, 1, errHost503)
	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatal(err)
	}
	m.evaluateAll()
	clock.Advance(initialBackoff)
	m.evaluateAll()
	if m.Conflict(testWopiSrc) || client.putCount() != 3 {
		t.Fatalf("conflict %v, putCount %d, want no conflict and 3 puts (one failed)", m.Conflict(testWopiSrc), client.putCount())
	}
}
