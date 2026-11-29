package room

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/session"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

func testCodec() *docsfile.Codec { return docsfile.NewCodec(8<<20, 1<<20, 1<<20, 0) }

func newDocsManager(client Client, clock Clock, opts ...Option) *Manager {
	return newTestManager(client, clock, append([]Option{WithPacker(editors.Docs, testCodec())}, opts...)...)
}

func observeEditor(m *Manager, wopiSrc, fileID, userID, token, editor string, expiresAt time.Time) {
	m.Observe(session.Claims{
		FileID: fileID, WOPISrc: wopiSrc, UserID: userID, UserName: userID,
		CanWrite: true, AccessToken: token, Editor: editor, ExpiresAt: expiresAt,
	})
}

func docsClaims(src, fileID, editor string) session.Claims {
	return session.Claims{FileID: fileID, WOPISrc: src, Editor: editor}
}

func pngAsset(n int) docsfile.Asset {
	data := append([]byte("\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"), bytes.Repeat([]byte{byte(n)}, n)...)
	return docsfile.Asset{ID: docsfile.AssetID(data), Ext: "png", Type: "image/png", Data: data}
}

func docWith(ids ...string) string {
	var b strings.Builder
	b.WriteString(`{"format":1,"schema":1,"blocks":[`)
	for i, id := range ids {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(`{"type":"image","props":{"url":"asset:` + id + `"}}`)
	}
	b.WriteString(`]}`)
	return b.String()
}

func unpack(t *testing.T, archive []byte) docsfile.Document {
	t.Helper()
	doc, err := docsfile.Read(archive, docsfile.Limits{MaxEntries: 100, MaxDocumentBytes: 1 << 20, MaxTotalBytes: 8 << 20})
	if err != nil {
		t.Fatalf("the host file is not a valid archive: %v", err)
	}
	return doc
}

func TestDocsSavePacksTheReferencedAssets(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))

	store := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs))
	used, unused := pngAsset(10), pngAsset(20)
	store.Merge(nil)
	for _, a := range []docsfile.Asset{used, unused} {
		if _, err := store.Add(a, 1<<20); err != nil {
			t.Fatal(err)
		}
	}
	body := docWith(used.ID)
	mustPutDocument(t, m, body)
	m.evaluateAll()

	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount = %d, want 1", got)
	}
	doc := unpack(t, client.lastPut().body)
	if string(doc.JSON) != body {
		t.Errorf("document.json = %q, want the pushed text", doc.JSON)
	}
	if len(doc.Assets) != 1 || doc.Assets[0].ID != used.ID {
		t.Fatalf("archive assets = %v, want only the referenced asset", doc.Assets)
	}
	if _, ok := store.Get(unused.ID); !ok {
		t.Error("the unreferenced asset left the store: undo in the page needs it")
	}

	// A new push that uses the asset again packs it again.
	clock.Advance(2 * time.Minute)
	mustPutDocument(t, m, docWith(used.ID, unused.ID))
	m.evaluateAll()
	if doc := unpack(t, client.lastPut().body); len(doc.Assets) != 2 {
		t.Fatalf("second archive has %d assets, want 2", len(doc.Assets))
	}
}

func TestDocsUploadAloneCausesNoSave(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	store := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs))
	if _, err := store.Add(pngAsset(10), 1<<20); err != nil {
		t.Fatal(err)
	}
	m.AssetAdded(docsClaims(testWopiSrc, "f-1", editors.Docs))
	m.mu.Lock()
	dirty := m.rooms[testWopiSrc].dirty
	m.mu.Unlock()
	if dirty {
		t.Fatal("a room with no pushed document is dirty after an upload")
	}
	m.evaluateAll()
	clock.Advance(5 * time.Minute)
	m.evaluateAll()
	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount = %d, want 0: an upload is no edit", got)
	}
	if err := m.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount after Shutdown = %d, want 0", got)
	}
}

func TestDocsFirstUnlockedSavePacks(t *testing.T) {
	client := newFakeClient()
	client.failLockGeneric = true
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	a := pngAsset(10)
	if _, err := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)).Add(a, 1<<20); err != nil {
		t.Fatal(err)
	}
	mustPutDocument(t, m, docWith(a.ID))
	m.evaluateAll()
	put := client.lastPut()
	if put.lock != "" {
		t.Fatalf("lock = %q, want the unlocked fallback", put.lock)
	}
	if doc := unpack(t, put.body); len(doc.Assets) != 1 {
		t.Fatalf("archive has %d assets, want 1", len(doc.Assets))
	}
}

func TestDocsCloseSavePacksAndDeletesTheStore(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	m.OnJoin("f-1", "alice", true)
	store := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs))
	a := pngAsset(10)
	if _, err := store.Add(a, 1<<20); err != nil {
		t.Fatal(err)
	}
	mustPutDocument(t, m, docWith(a.ID))
	m.evaluateAll()
	clock.Advance(2 * time.Minute)
	mustPutDocument(t, m, docWith(a.ID, strings.Repeat("e", 32)))
	m.OnLeave("f-1", "alice", true)
	clock.Advance(closeGrace + time.Second)
	m.evaluateAll()

	if got := client.putCount(); got != 2 {
		t.Fatalf("putCount = %d, want 2 (the close save)", got)
	}
	if doc := unpack(t, client.lastPut().body); len(doc.Assets) != 1 || !strings.Contains(string(doc.JSON), strings.Repeat("e", 32)) {
		t.Fatalf("close archive = %d assets, json %q", len(doc.Assets), doc.JSON)
	}
	if fresh := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)); fresh == store || fresh.Bytes() != 0 {
		t.Fatal("the asset store survived the end of the room")
	}
}

func TestDocsShutdownFlushPacks(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	a := pngAsset(10)
	if _, err := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)).Add(a, 1<<20); err != nil {
		t.Fatal(err)
	}
	mustPutDocument(t, m, docWith(a.ID))
	if err := m.Shutdown(context.Background()); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}
	if got := client.putCount(); got != 1 {
		t.Fatalf("putCount = %d, want 1", got)
	}
	if doc := unpack(t, client.lastPut().body); len(doc.Assets) != 1 {
		t.Fatalf("flush archive has %d assets, want 1", len(doc.Assets))
	}
}

func TestOtherEditorsAreUntouched(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", "md", clock.Now().Add(time.Hour))
	if store := m.AssetStore(docsClaims(testWopiSrc, "f-1", "md")); store != nil {
		t.Fatal("a md room has an asset store")
	}
	mustPutDocument(t, m, "# plain\n")
	m.evaluateAll()
	if got := string(client.lastPut().body); got != "# plain\n" {
		t.Fatalf("PutFile body = %q, want the pushed bytes", got)
	}
}

type failingPacker struct{ err error }

func (p failingPacker) Pack([]byte, *docsfile.Store) ([]byte, []string, error) {
	return nil, nil, p.err
}
func (p failingPacker) Unpack([]byte) ([]byte, []docsfile.Asset, error) { return nil, nil, p.err }
func (p failingPacker) HostLimit() int64                                { return 1 << 20 }

func TestDocsPackFailureIsASaveFailure(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	boom := errors.New("pack failed")
	m := newTestManager(client, clock, WithPacker(editors.Docs, failingPacker{boom}))
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	mustPutDocument(t, m, docWith())
	m.evaluateAll()
	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount = %d, want 0 after a pack failure", got)
	}
	m.mu.Lock()
	dirty, backoff := m.rooms[testWopiSrc].dirty, m.rooms[testWopiSrc].backoff
	m.mu.Unlock()
	if !dirty || backoff == 0 {
		t.Fatalf("dirty = %v, backoff = %v, want a dirty room with a backoff", dirty, backoff)
	}
}

func TestDocsArchiveAboveTheLimitIsNotSaved(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newTestManager(client, clock, WithPacker(editors.Docs, docsfile.NewCodec(2000, 1<<20, 1<<20, 0)))
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	a := pngAsset(5000)
	if _, err := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)).Add(a, 1<<20); err != nil {
		t.Fatal(err)
	}
	mustPutDocument(t, m, docWith(a.ID))
	m.evaluateAll()
	if got := client.putCount(); got != 0 {
		t.Fatalf("putCount = %d, want 0: the archive passes the limit", got)
	}
}

func TestDocsReloadDropsTheStore(t *testing.T) {
	m, src := reloadFixtureDocs(t)
	store := m.AssetStore(docsClaims(src, hostFileID, editors.Docs))
	if store.Bytes() == 0 || !store.Loaded() {
		t.Fatal("the fixture has no assets")
	}
	if err := m.ResolveConflict(src, false); err != nil {
		t.Fatalf("ResolveConflict(reload) error = %v", err)
	}
	if store.Bytes() != 0 || store.Loaded() {
		t.Fatalf("after the reload: bytes = %d, loaded = %v, want an empty store that is not loaded", store.Bytes(), store.Loaded())
	}
	calls := 0
	err := store.EnsureLoaded(func() ([]docsfile.Asset, error) { calls++; return []docsfile.Asset{pngAsset(10)}, nil })
	if err != nil || calls != 1 || store.Bytes() == 0 {
		t.Fatalf("refill: error %v, calls %d, bytes %d", err, calls, store.Bytes())
	}
}

func TestDocsDiscardDocumentDropsTheStore(t *testing.T) {
	m, src := reloadFixtureDocs(t)
	store := m.AssetStore(docsClaims(src, hostFileID, editors.Docs))
	m.DiscardDocument(hostFileID)
	if store.Bytes() != 0 || store.Loaded() {
		t.Fatal("DiscardDocument kept the assets")
	}
}

func reloadFixtureDocs(t *testing.T) (*Manager, string) {
	t.Helper()
	f := newHostFixture(t, time.Hour)
	aliceToken := f.host.MintToken("alice", hostFileID)
	bobToken := f.host.MintToken("bob", hostFileID)
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(f.client, clock, WithOnReloadRequired(func(string) {}))
	if err := f.client.Lock(context.Background(), f.src, bobToken, "some-other-editor-lock"); err != nil {
		t.Fatal(err)
	}
	observeEditor(m, f.src, hostFileID, "alice", aliceToken, editors.Docs, clock.Now().Add(24*time.Hour))
	store := m.AssetStore(docsClaims(f.src, hostFileID, editors.Docs))
	a := pngAsset(10)
	store.Merge([]docsfile.Asset{a})
	mustPutDocumentAs(t, m, f.src, docWith(a.ID), "alice")
	m.evaluateAll()
	if !m.Conflict(f.src) {
		t.Fatal("Conflict() = false, want true")
	}
	return m, f.src
}

func TestDocsPassTimeoutGrowsWithTheBytes(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	observeEditor(m, testWopiSrc+"2", "f-2", "alice", "tok-a", "md", clock.Now().Add(time.Hour))
	store := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs))
	m.mu.Lock()
	docsRoom, mdRoom := m.rooms[testWopiSrc], m.rooms[testWopiSrc+"2"]
	m.mu.Unlock()
	if got, want := m.planPass(docsRoom, clock.Now()).timeout, wopiclient.TransferTimeout(8<<20); got != want {
		t.Fatalf("timeout with an unloaded store = %v, want %v (the host file will be read)", got, want)
	}
	store.Merge(nil)
	if _, err := store.Add(pngAsset(3<<20), 8<<20); err != nil {
		t.Fatal(err)
	}
	if got, want := m.planPass(docsRoom, clock.Now()).timeout, wopiclient.TransferTimeout(3<<20+60); got != want || got <= callTimeout {
		t.Fatalf("docs pass timeout = %v, want %v", got, want)
	}
	if got := m.planPass(mdRoom, clock.Now()).timeout; got != callTimeout {
		t.Fatalf("md pass timeout = %v, want %v", got, callTimeout)
	}
}

func TestDocsArchiveIsDeterministicAcrossSaves(t *testing.T) {
	var bodies [2][]byte
	for i := range bodies {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		m := newDocsManager(client, clock)
		observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
		a, b := pngAsset(10), pngAsset(30)
		store := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs))
		for _, x := range []docsfile.Asset{a, b} {
			if _, err := store.Add(x, 1<<20); err != nil {
				t.Fatal(err)
			}
		}
		mustPutDocument(t, m, docWith(a.ID, b.ID))
		m.evaluateAll()
		client.mu.Lock()
		if len(client.putCalls) != 1 {
			client.mu.Unlock()
			t.Fatalf("PutFile count %d, want 1", len(client.putCalls))
		}
		bodies[i] = client.putCalls[0].body
		client.mu.Unlock()
	}
	if !bytes.Equal(bodies[0], bodies[1]) {
		t.Fatal("two saves of the same state gave different archives")
	}
	zr, err := zip.NewReader(bytes.NewReader(bodies[0]), int64(len(bodies[0])))
	if err != nil {
		t.Fatal(err)
	}
	rc, _ := zr.File[len(zr.File)-1].Open()
	info, _ := io.ReadAll(rc)
	_ = rc.Close()
	if !strings.Contains(string(info), `"schema":1`) {
		t.Fatalf("info.json = %s, want the schema of the document", info)
	}
}
