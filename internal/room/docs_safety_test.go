package room

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

func hostArchive(t *testing.T, doc string, assets ...docsfile.Asset) []byte {
	t.Helper()
	b, err := docsfile.Write([]byte(doc), assets, docsfile.UniformLimits(1<<22))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// B1: a save loads the host archive first, so the images of the host file are kept.
func TestDocsSaveLoadsTheStoreBeforePacking(t *testing.T) {
	client := newFakeClient()
	hostImage := pngAsset(10)
	client.hostFile = hostArchive(t, docWith(hostImage.ID), hostImage)
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	mustPutDocument(t, m, docWith(hostImage.ID))
	m.evaluateAll()

	if client.putCount() != 1 {
		t.Fatalf("putCount = %d, want 1", client.putCount())
	}
	if doc := unpack(t, client.lastPut().body); len(doc.Assets) != 1 || doc.Assets[0].ID != hostImage.ID {
		t.Fatalf("archive assets = %v, want the image of the host file", doc.Assets)
	}
	if client.getCalls != 1 {
		t.Fatalf("GetFile calls = %d, want 1", client.getCalls)
	}

	clock.Advance(2 * time.Minute)
	mustPutDocument(t, m, docWith(hostImage.ID)+" ")
	m.evaluateAll()
	if client.getCalls != 1 {
		t.Fatalf("GetFile calls = %d after a second save, want 1 (the store is loaded)", client.getCalls)
	}
}

func TestDocsSaveFailsWhenTheLoadFails(t *testing.T) {
	client := newFakeClient()
	hostImage := pngAsset(10)
	client.hostFile = hostArchive(t, docWith(hostImage.ID), hostImage)
	client.getErr = errors.New("host down")
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	mustPutDocument(t, m, docWith(hostImage.ID))
	m.evaluateAll()

	if client.putCount() != 0 {
		t.Fatalf("putCount = %d, want 0: the room must not write after a failed load", client.putCount())
	}
	m.mu.Lock()
	dirty, backoff := m.rooms[testWopiSrc].dirty, m.rooms[testWopiSrc].backoff
	m.mu.Unlock()
	if !dirty || backoff == 0 {
		t.Fatalf("dirty = %v, backoff = %v, want a dirty room with a backoff", dirty, backoff)
	}

	client.mu.Lock()
	client.getErr = nil
	client.mu.Unlock()
	clock.Advance(2 * time.Second)
	m.evaluateAll()
	if client.putCount() != 1 {
		t.Fatalf("putCount = %d after the host came back, want 1", client.putCount())
	}
	if doc := unpack(t, client.lastPut().body); len(doc.Assets) != 1 {
		t.Fatalf("archive has %d assets, want 1", len(doc.Assets))
	}
}

func TestDocsSaveRefusesAnInvalidHostFile(t *testing.T) {
	for name, host := range map[string][]byte{
		"not an archive": []byte("# markdown"),
		"newer format":   hostArchiveFormat(t, 3),
	} {
		t.Run(name, func(t *testing.T) {
			client := newFakeClient()
			client.hostFile = host
			clock := newFakeClock(time.Unix(0, 0))
			m := newDocsManager(client, clock)
			observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
			mustPutDocument(t, m, docWith())
			m.evaluateAll()
			if client.putCount() != 0 {
				t.Fatal("the room overwrote a host file that it cannot read")
			}
		})
	}
}

func hostArchiveFormat(t *testing.T, format int) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, _ := zw.Create(docsfile.InfoName)
	_, _ = w.Write([]byte(`{"format":` + strconv.Itoa(format) + `}`))
	w, _ = zw.Create(docsfile.DocumentName)
	_, _ = w.Write([]byte(docWith()))
	_ = zw.Close()
	return buf.Bytes()
}

type recordingHandler struct {
	mu    sync.Mutex
	lines []string
}

func (h *recordingHandler) Enabled(context.Context, slog.Level) bool { return true }
func (h *recordingHandler) Handle(_ context.Context, r slog.Record) error {
	var b strings.Builder
	b.WriteString(r.Message)
	r.Attrs(func(a slog.Attr) bool { b.WriteString(" " + a.Key + "=" + a.Value.String()); return true })
	h.mu.Lock()
	h.lines = append(h.lines, b.String())
	h.mu.Unlock()
	return nil
}
func (h *recordingHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *recordingHandler) WithGroup(string) slog.Handler      { return h }

// B1(b): an identifier that nothing holds does not stop the save; the room logs it.
func TestDocsSaveGoesOnWithAMissingAsset(t *testing.T) {
	rec := &recordingHandler{}
	old := slog.Default()
	slog.SetDefault(slog.New(rec))
	t.Cleanup(func() { slog.SetDefault(old) })

	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	lost := strings.Repeat("d", 32)
	mustPutDocument(t, m, docWith(lost))
	m.evaluateAll()
	if client.putCount() != 1 {
		t.Fatalf("putCount = %d, want 1", client.putCount())
	}
	if doc := unpack(t, client.lastPut().body); string(doc.JSON) != docWith(lost) || len(doc.Assets) != 0 {
		t.Fatalf("archive = %q with %d assets", doc.JSON, len(doc.Assets))
	}
	rec.mu.Lock()
	defer rec.mu.Unlock()
	for _, l := range rec.lines {
		if strings.Contains(l, lost) && strings.Contains(l, testWopiSrc) {
			return
		}
	}
	t.Fatalf("no log line names the asset and the file: %q", rec.lines)
}

type resetPacker struct {
	Packer
	store *docsfile.Store
}

func (p resetPacker) Pack(doc []byte, s *docsfile.Store) ([]byte, []string, error) {
	p.store.Reset()
	return p.Packer.Pack(doc, s)
}

// A reload that clears the store during the save must not give an archive with no images.
func TestDocsSaveWritesNothingWhenAReloadClearsTheStore(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	m.mu.Lock()
	rs := m.rooms[testWopiSrc]
	rs.packer = resetPacker{Packer: testCodec(), store: rs.assets}
	m.mu.Unlock()
	mustPutDocument(t, m, docWith())
	m.evaluateAll()
	if client.putCount() != 0 {
		t.Fatal("the room wrote an archive from a store that a reload cleared")
	}
	// The next pass loads the store again and saves.
	m.mu.Lock()
	rs.packer = testCodec()
	m.mu.Unlock()
	m.evaluateAll()
	if client.putCount() != 1 {
		t.Fatalf("putCount = %d after the next pass, want 1", client.putCount())
	}
	if doc := unpack(t, client.lastPut().body); string(doc.JSON) != docWith() {
		t.Fatalf("saved document = %q", doc.JSON)
	}
}

// A body that the reader of the server refuses is never written.
func TestDocsSaveWritesNothingForABadDocument(t *testing.T) {
	for _, body := range []string{
		"this is not JSON",
		"",
		`{"format":7,"schema":1,"blocks":[]}`,
		`{"schema":1}`,
		`{"format":1,"schema":-3}`,
		strings.Repeat("[", 20000) + strings.Repeat("]", 20000),
	} {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		m := newDocsManager(client, clock)
		observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
		mustPutDocument(t, m, body)
		m.evaluateAll()
		if client.putCount() != 0 {
			t.Errorf("the room wrote an archive for the body %.20q", body)
		}
	}
}

// A room keeps its first editor.
func TestRoomEditorIsFixedAtItsFirstSession(t *testing.T) {
	t.Run("md then docs", func(t *testing.T) {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		m := newDocsManager(client, clock)
		observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", "md", clock.Now().Add(time.Hour))
		mustPutDocument(t, m, "# markdown text\n")
		if m.Admit(docsClaims(testWopiSrc, "f-1", editors.Docs)) == fileapi.Admitted {
			t.Fatal("a docs session was admitted to an md room")
		}
		observeEditor(m, testWopiSrc, "f-1", "bob", "tok-b", editors.Docs, clock.Now().Add(time.Hour))
		if store := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)); store != nil {
			t.Fatal("a docs session got an asset store in an md room")
		}
		m.evaluateAll()
		if got := string(client.lastPut().body); got != "# markdown text\n" {
			t.Fatalf("written bytes = %q, want the markdown text", got)
		}
		m.mu.Lock()
		_, bobKnown := m.rooms[testWopiSrc].tokens["bob"]
		m.mu.Unlock()
		if bobKnown {
			t.Fatal("the token of the refused session is in the room")
		}
	})
	t.Run("docs then md", func(t *testing.T) {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		m := newDocsManager(client, clock)
		observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
		store := m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs))
		if m.Admit(docsClaims(testWopiSrc, "f-1", "md")) == fileapi.Admitted {
			t.Fatal("an md session was admitted to a docs room")
		}
		if m.AssetStore(docsClaims(testWopiSrc, "f-1", "md")) != nil {
			t.Fatal("an md session got the asset store")
		}
		if m.AssetStore(docsClaims(testWopiSrc, "f-1", editors.Docs)) != store {
			t.Fatal("the store of the room changed")
		}
	})
	t.Run("a new room takes a new editor", func(t *testing.T) {
		client := newFakeClient()
		clock := newFakeClock(time.Unix(0, 0))
		m := newDocsManager(client, clock)
		observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", "md", clock.Now().Add(time.Hour))
		m.OnJoin("f-1", "alice", true)
		m.OnLeave("f-1", "alice", true)
		clock.Advance(closeGrace + time.Second)
		m.evaluateAll()
		if m.Admit(docsClaims(testWopiSrc, "f-1", editors.Docs)) != fileapi.Admitted {
			t.Fatal("the room was deleted, and a docs session is refused")
		}
	})
}

type blockingUnlockClient struct {
	*fakeClient
	onUnlock func()
}

func (c *blockingUnlockClient) Unlock(ctx context.Context, src, token, lock string) error {
	if c.onUnlock != nil {
		c.onUnlock()
	}
	return c.fakeClient.Unlock(ctx, src, token, lock)
}

// B1(c): a rejoin or a new document during the Unlock of performClose keeps the room.
func TestCloseKeepsTheRoomWhenAUserRejoinsDuringUnlock(t *testing.T) {
	for _, editor := range []string{"md", editors.Docs} {
		for name, during := range map[string]func(m *Manager){
			"rejoin":   func(m *Manager) { m.OnJoin("f-1", "alice", false) },
			"document": func(m *Manager) { mustPutDocument(t, m, docWith()) },
		} {
			t.Run(editor+" "+name, func(t *testing.T) {
				client := &blockingUnlockClient{fakeClient: newFakeClient()}
				clock := newFakeClock(time.Unix(0, 0))
				m := newDocsManager(client, clock)
				observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editor, clock.Now().Add(time.Hour))
				m.OnJoin("f-1", "alice", true)
				m.evaluateAll() // takes the lock
				m.OnLeave("f-1", "alice", true)
				client.onUnlock = func() { during(m) }
				clock.Advance(closeGrace + time.Second)
				m.evaluateAll()
				client.onUnlock = nil

				m.mu.Lock()
				_, kept := m.byFileID["f-1"]
				m.mu.Unlock()
				if !kept {
					t.Fatal("the room was deleted while a user was back")
				}
			})
		}
	}
}
