package room

import (
	"errors"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

// garbageHostRoom builds a dirty docs room with an unloaded store, an upload, a live user, and a host file that the reader refuses.
func garbageHostRoom(t *testing.T, host []byte, opts ...Option) (*Manager, *fakeClient, *fakeClock, docsfile.Asset) {
	t.Helper()
	client := newFakeClient()
	client.hostFile = host
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock, opts...)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(10*time.Hour))
	m.OnJoin("f-1", "alice", true)
	img := pngAsset(10)
	if _, err := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)).Add(img, 1<<20); err != nil {
		t.Fatal(err)
	}
	mustPutDocument(t, m, docWith(img.ID))
	return m, client, clock, img
}

func roomExists(m *Manager) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.byFileID["f-1"]
	return ok
}

func closeRoom(m *Manager, clock *fakeClock) {
	m.OnLeave("f-1", "alice", true)
	for range 4 {
		clock.Advance(closeGrace + time.Second)
		m.evaluateAll()
	}
}

// N2: a host file that the reader refuses is a foreign change: the room enters the conflict state.
func TestDocsUnreadableHostFileEntersConflict(t *testing.T) {
	for name, host := range map[string][]byte{
		"not an archive": []byte("garbage from another program"),
		"newer format":   hostArchiveFormat(t, 3),
	} {
		t.Run(name, func(t *testing.T) {
			var states []bool
			m, client, _, _ := garbageHostRoom(t, host, WithOnConflictChange(func(_ string, inConflict, _ bool, _ string) { states = append(states, inConflict) }))
			m.evaluateAll()
			if !m.Conflict(testWopiSrc) {
				t.Fatal("no conflict after the host file became unreadable")
			}
			if len(states) == 0 || !states[len(states)-1] {
				t.Fatalf("the pages got the conflict states %v, want a last state true", states)
			}
			if client.putCount() != 0 {
				t.Fatal("the room wrote while it is in conflict")
			}
		})
	}
}

func TestDocsConflictKeepMyVersionWritesTheStoredAssets(t *testing.T) {
	m, client, clock, img := garbageHostRoom(t, []byte("garbage from another program"))
	m.evaluateAll()
	if !m.Conflict(testWopiSrc) {
		t.Fatal("no conflict")
	}
	if err := m.ResolveConflict(testWopiSrc, true); err != nil {
		t.Fatal(err)
	}
	m.evaluateAll()
	if client.putCount() != 1 {
		t.Fatalf("putCount = %d, want 1 after keep my version", client.putCount())
	}
	doc := unpack(t, client.lastPut().body)
	if string(doc.JSON) != docWith(img.ID) || len(doc.Assets) != 1 || doc.Assets[0].ID != img.ID {
		t.Fatalf("saved archive = %q with %d assets, want the document and the uploaded image", doc.JSON, len(doc.Assets))
	}
	if m.Conflict(testWopiSrc) {
		t.Fatal("the room is still in conflict")
	}
	closeRoom(m, clock)
	if roomExists(m) || client.unlockCount() == 0 {
		t.Fatalf("after the last leave: room exists = %v, unlocks = %d, want a closed and unlocked room", roomExists(m), client.unlockCount())
	}
}

func TestDocsConflictLoadHostVersionDropsTheDocument(t *testing.T) {
	var reloads int
	m, client, clock, _ := garbageHostRoom(t, []byte("garbage from another program"), WithOnReloadRequired(func(string) { reloads++ }))
	m.evaluateAll()
	if !m.Conflict(testWopiSrc) {
		t.Fatal("no conflict")
	}
	store := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs))
	if err := m.ResolveConflict(testWopiSrc, false); err != nil {
		t.Fatal(err)
	}
	if reloads != 1 {
		t.Fatalf("reload hook ran %d times, want 1", reloads)
	}
	m.DiscardDocument("f-1")
	if _, ok := m.GetDocument(testWopiSrc); ok {
		t.Fatal("the room kept its document")
	}
	if store.Bytes() != 0 || store.Loaded() {
		t.Fatal("the store was not dropped")
	}
	m.evaluateAll()
	if client.putCount() != 0 {
		t.Fatal("the room wrote after the reload")
	}
	closeRoom(m, clock)
	if roomExists(m) || client.unlockCount() == 0 {
		t.Fatalf("after the last leave: room exists = %v, unlocks = %d, want a closed and unlocked room", roomExists(m), client.unlockCount())
	}
}

// A network error of the host at the load is a failed save with back-off, not a conflict.
func TestDocsNetworkErrorAtTheLoadIsNoConflict(t *testing.T) {
	m, client, _, _ := garbageHostRoom(t, nil)
	client.getErr = errors.New("connection reset")
	m.evaluateAll()
	if m.Conflict(testWopiSrc) {
		t.Fatal("a network error entered the conflict state")
	}
	m.mu.Lock()
	backoff := m.rooms[testWopiSrc].backoff
	m.mu.Unlock()
	if backoff == 0 || client.putCount() != 0 {
		t.Fatalf("backoff = %v, puts = %d, want a back-off and no put", backoff, client.putCount())
	}
}

// N7: a load of the host file with a version that this room did not write is a foreign change.
func TestDocsLoadAfterASaveComparesTheVersion(t *testing.T) {
	for name, changed := range map[string]bool{"same version": false, "changed version": true} {
		t.Run(name, func(t *testing.T) {
			client := newFakeClient()
			clock := newFakeClock(time.Unix(0, 0))
			m := newDocsManager(client, clock)
			observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(10*time.Hour))
			store := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs))
			store.Merge(nil)
			mustPutDocument(t, m, docWith())
			m.evaluateAll()
			if client.putCount() != 1 {
				t.Fatalf("putCount = %d, want 1", client.putCount())
			}
			store.Reset()
			if changed {
				client.hostChanges()
			}
			clock.Advance(2 * time.Minute)
			mustPutDocument(t, m, docWith()+" ")
			m.evaluateAll()
			if got := m.Conflict(testWopiSrc); got != changed {
				t.Fatalf("Conflict() = %v, want %v", got, changed)
			}
			wantPuts := 2
			if changed {
				wantPuts = 1
			}
			if client.putCount() != wantPuts {
				t.Fatalf("putCount = %d, want %d", client.putCount(), wantPuts)
			}
		})
	}
}

// N7: when every token gets ErrNoWriteAccess at the load, the room reports a lost write access.
func TestDocsLoadWithNoWriteTokensMarksWriteLost(t *testing.T) {
	m, client, _, _ := garbageHostRoom(t, nil)
	client.getNoWrite = true
	m.evaluateAll()
	if !m.SaveStalled(testWopiSrc) {
		t.Fatal("SaveStalled() = false, want true: no token can write")
	}
}

// N4: a token with no editor never fixes the editor of a room, and a room with a Packer refuses it.
func TestEmptyEditorTokenNeverFixesTheEditor(t *testing.T) {
	t.Run("empty first, then md", func(t *testing.T) {
		m := newDocsManager(newFakeClient(), newFakeClock(time.Unix(0, 0)))
		if m.Admit(docsClaims(testWopiSrc, "f-1", "")) != fileapi.Admitted {
			t.Fatal("an old token was refused by a fresh room")
		}
		if m.Admit(docsClaims(testWopiSrc, "f-1", "md")) != fileapi.Admitted {
			t.Fatal("an md session was refused after an old token")
		}
		if m.Admit(docsClaims(testWopiSrc, "f-1", "")) != fileapi.Admitted {
			t.Fatal("an old token was refused by an md room")
		}
		if m.Admit(docsClaims(testWopiSrc, "f-1", editors.Docs)) == fileapi.Admitted {
			t.Fatal("a docs session was admitted to an md room")
		}
	})
	t.Run("empty first, then docs", func(t *testing.T) {
		m := newDocsManager(newFakeClient(), newFakeClock(time.Unix(0, 0)))
		m.Admit(docsClaims(testWopiSrc, "f-1", ""))
		if m.Admit(docsClaims(testWopiSrc, "f-1", editors.Docs)) != fileapi.Admitted {
			t.Fatal("a docs session was refused after an old token")
		}
		if m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)) == nil {
			t.Fatal("the docs room has no store")
		}
		if m.Admit(docsClaims(testWopiSrc, "f-1", "")) == fileapi.Admitted {
			t.Fatal("an old token was admitted to a docs room")
		}
		if m.AssetStore(docsClaims(testWopiSrc, "f-1", "")) != nil {
			t.Fatal("an old token got the asset store of a docs room")
		}
	})
}
