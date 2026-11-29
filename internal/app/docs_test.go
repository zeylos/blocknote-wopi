package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

const (
	docsFile   = "doc.docs"
	docsFileID = "doc-docs"
)

// docsSession is one launched session for the file doc.docs.
type docsSession struct {
	access string
	token  string
	src    string
}

func (s *stack) launchDocs(user string) docsSession {
	s.t.Helper()
	rec := s.do(http.MethodGet, "/fakewopi/launch?user="+user+"&file="+docsFile, "", "")
	if rec.Code != http.StatusOK {
		s.t.Fatalf("GET /fakewopi/launch: status %d, body: %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	access := extractAttr(s.t, body, `name="access_token" value="`)
	actionURL, err := url.Parse(extractAttr(s.t, body, `action="`))
	if err != nil {
		s.t.Fatal(err)
	}
	src := actionURL.Query().Get("WOPISrc")
	token, fileID := realLaunchTTL(s.t, s.mux, access, src, time.Hour)
	if fileID != docsFileID {
		s.t.Fatalf("launched fileID = %q, want %s", fileID, docsFileID)
	}
	return docsSession{access: access, token: token, src: src}
}

func (s *stack) setHostFile(data []byte) {
	s.t.Helper()
	req := httptest.NewRequest(http.MethodPut, "/fakewopi/_file?file="+docsFile, bytes.NewReader(data))
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		s.t.Fatalf("PUT /fakewopi/_file: status %d, body: %s", rec.Code, rec.Body.String())
	}
}

func (s *stack) hostFile() []byte {
	s.t.Helper()
	rec := s.do(http.MethodGet, "/fakewopi/_file?file="+docsFile, "", "")
	if rec.Code != http.StatusOK {
		s.t.Fatalf("GET /fakewopi/_file: status %d", rec.Code)
	}
	return rec.Body.Bytes()
}

func (s *stack) docsPutCount() int {
	s.t.Helper()
	rec := s.do(http.MethodGet, "/fakewopi/_state?file="+docsFile, "", "")
	var st struct {
		PutCount int `json:"putCount"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		s.t.Fatalf("decode state: %v", err)
	}
	return st.PutCount
}

func (s *stack) waitDocsPut(count int) {
	s.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if s.docsPutCount() >= count {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	s.t.Fatalf("the host got %d PutFile calls, want %d", s.docsPutCount(), count)
}

// seedDocs joins as the seeder of the room, loads the file, and seeds it. It returns the epoch.
func (s *stack) seedDocs(name string, ds docsSession) (*relaytest.Conn, string) {
	s.t.Helper()
	c := relaytest.Dial(s.t, s.sock.Client, "ws://relay/ws?room="+docsFileID, name)
	c.JoinAs(ds.token, "docs", 1)
	w := relaytest.Expect[relaytest.Welcome](c)
	relaytest.Expect[relaytest.SeedRequest](c)
	rec := s.do(http.MethodGet, "/api/file?room="+docsFileID, ds.token, "")
	if rec.Code != http.StatusOK {
		s.t.Fatalf("GET /api/file: status %d, body: %s", rec.Code, rec.Body.String())
	}
	c.Update([]byte("seed"))
	c.Seeded()
	for synced, syncer := false, false; !synced || !syncer; {
		switch f := c.Next().(type) {
		case relaytest.Synced:
			synced = true
		case relaytest.Role:
			syncer = syncer || f.Syncer
		}
	}
	return c, w.Epoch
}

func (s *stack) pushDocs(ds docsSession, epoch, doc string) int {
	s.t.Helper()
	return s.do(http.MethodPut, "/api/file?pos=0&n=1&epoch="+epoch+"&room="+docsFileID, ds.token, doc).Code
}

func (s *stack) upload(ds docsSession, data []byte) (int, string) {
	s.t.Helper()
	rec := s.do(http.MethodPost, "/api/assets?room="+docsFileID, ds.token, string(data))
	if rec.Code != http.StatusCreated && rec.Code != http.StatusOK {
		return rec.Code, ""
	}
	var info struct{ ID string }
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		s.t.Fatalf("decode the upload answer: %v", err)
	}
	return rec.Code, info.ID
}

func png(n int) []byte {
	return append([]byte("\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"), bytes.Repeat([]byte{byte(n)}, n)...)
}

func docsArchive(t *testing.T, doc string, assets ...[]byte) []byte {
	t.Helper()
	var as []docsfile.Asset
	for _, data := range assets {
		as = append(as, docsfile.Asset{ID: docsfile.AssetID(data), Ext: "png", Type: "image/png", Data: data})
	}
	b, err := docsfile.Write([]byte(doc), as, docsfile.UniformLimits(1<<24))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func readArchive(t *testing.T, b []byte) docsfile.Document {
	t.Helper()
	doc, err := docsfile.Read(b, docsfile.Limits{MaxEntries: 100, MaxDocumentBytes: 1 << 20, MaxTotalBytes: 1 << 24})
	if err != nil {
		t.Fatalf("the host file is not a valid archive: %v", err)
	}
	return doc
}

func refs(ids ...string) string {
	var parts []string
	for _, id := range ids {
		parts = append(parts, `{"type":"image","props":{"url":"asset:`+id+`"}}`)
	}
	return `{"format":1,"schema":1,"blocks":[` + strings.Join(parts, ",") + `]}`
}

func TestDocsFullChain(t *testing.T) {
	s := newStack(t)
	hostOld, hostUnused := png(10), png(11)
	initial := refs(docsfile.AssetID(hostOld))
	s.setHostFile(docsArchive(t, initial, hostOld, hostUnused))
	alice, bob := s.launchDocs("alice"), s.launchDocs("bob")

	rec := s.do(http.MethodGet, "/api/file", alice.token, "")
	if rec.Code != http.StatusOK || rec.Body.String() != initial {
		t.Fatalf("GET /api/file: status %d, body %q, want document.json", rec.Code, rec.Body.String())
	}

	// A reader fetches an asset of the host file.
	rec = s.do(http.MethodGet, "/api/assets/"+docsfile.AssetID(hostOld)+"?room="+docsFileID, bob.token, "")
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), hostOld) {
		t.Fatalf("reader GET asset: status %d", rec.Code)
	}
	if code, _ := s.upload(bob, png(5)); code != http.StatusForbidden {
		t.Fatalf("reader upload: status %d, want 403", code)
	}

	c, epoch := s.seedDocs("alice", alice)
	before := s.docsPutCount()

	id := docsChainUpload(t, s, alice, bob, epoch, before)

	edit(t, c)
	doc := refs(docsfile.AssetID(hostOld), id)
	if code := s.pushDocs(alice, epoch, doc); code != http.StatusNoContent {
		t.Fatalf("push: status %d, want 204", code)
	}
	s.waitDocsPut(before + 1)

	wantSavedAssets(t, s, doc, docsfile.AssetID(hostOld), docsfile.AssetID(hostUnused), id)

	// A GET of the file now answers the retained document.
	if rec := s.do(http.MethodGet, "/api/file", bob.token, ""); rec.Body.String() != doc {
		t.Fatalf("GET /api/file after the push = %q", rec.Body.String())
	}

	docsChainFlush(t, s, alice, epoch, id)
}

func docsChainFlush(t *testing.T, s *stack, alice docsSession, epoch, id string) {
	// The shutdown flush packs too: a new push, then a flush with no wait for the loop.
	doc2 := refs(id)
	if code := s.pushDocs(alice, epoch, doc2); code != http.StatusNoContent {
		t.Fatalf("second push: status %d", code)
	}
	if err := s.rooms.Shutdown(context.Background()); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}
	saved := readArchive(t, s.hostFile())
	if string(saved.JSON) != doc2 || len(saved.Assets) != 1 || saved.Assets[0].ID != id {
		t.Fatalf("flushed archive = %q with %d assets", saved.JSON, len(saved.Assets))
	}
}

func wantSavedAssets(t *testing.T, s *stack, doc, oldID, unusedID, id string) {
	saved := readArchive(t, s.hostFile())
	if string(saved.JSON) != doc {
		t.Fatalf("saved document.json = %q, want the pushed text", saved.JSON)
	}
	got := map[string]bool{}
	for _, a := range saved.Assets {
		got[a.ID] = true
	}
	if len(got) != 2 || !got[oldID] || !got[id] || got[unusedID] {
		t.Fatalf("saved assets = %v, want the two referenced assets and not the unused one", got)
	}
}

// docsChainUpload uploads one new image and returns its asset id.
func docsChainUpload(t *testing.T, s *stack, alice, bob docsSession, epoch string, before int) string {
	newImage := png(40)
	code, id := s.upload(alice, newImage)
	if code != http.StatusCreated || id != docsfile.AssetID(newImage) {
		t.Fatalf("upload: status %d, id %q", code, id)
	}
	if code, _ := s.upload(alice, newImage); code != http.StatusOK {
		t.Fatalf("second upload: status %d, want 200", code)
	}
	if code := s.pushDocs(alice, epoch, refs()); code != http.StatusAccepted {
		t.Fatalf("push before an edit: status %d, want 202", code)
	}
	time.Sleep(50 * time.Millisecond)
	if n := s.docsPutCount(); n != before {
		t.Fatalf("an upload caused %d PutFile calls", n-before)
	}

	// The reader sees the new asset.
	rec := s.do(http.MethodGet, "/api/assets/"+id+"?room="+docsFileID, bob.token, "")
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), newImage) {
		t.Fatalf("reader GET of the new asset: status %d", rec.Code)
	}
	return id
}

func TestDocsNewDocumentFromAZeroByteFile(t *testing.T) {
	s := newStack(t)
	alice := s.launchDocs("alice")
	rec := s.do(http.MethodGet, "/api/file", alice.token, "")
	if rec.Code != http.StatusOK || rec.Body.Len() != 0 {
		t.Fatalf("GET /api/file of a zero-byte file: status %d, %d bytes, want 200 and none", rec.Code, rec.Body.Len())
	}
	c, epoch := s.seedDocs("alice", alice)
	image := png(30)
	_, id := s.upload(alice, image)
	edit(t, c)
	doc := refs(id)
	if code := s.pushDocs(alice, epoch, doc); code != http.StatusNoContent {
		t.Fatalf("push: status %d", code)
	}
	s.waitDocsPut(1)
	saved := readArchive(t, s.hostFile())
	if string(saved.JSON) != doc || len(saved.Assets) != 1 || !bytes.Equal(saved.Assets[0].Data, image) {
		t.Fatalf("saved archive = %q with %d assets", saved.JSON, len(saved.Assets))
	}
}

func TestDocsInvalidArchiveIsNeverWritten(t *testing.T) {
	s := newStack(t)
	junk := []byte("# a markdown file with the name of a docs file\n")
	s.setHostFile(junk)
	alice := s.launchDocs("alice")
	rec := s.do(http.MethodGet, "/api/file", alice.token, "")
	if rec.Code != http.StatusUnprocessableEntity || !strings.Contains(rec.Body.String(), `"docs-invalid"`) {
		t.Fatalf("GET /api/file: status %d, body %s, want 422 docs-invalid", rec.Code, rec.Body.String())
	}
	rec = s.do(http.MethodGet, "/api/assets/"+strings.Repeat("a", 32)+"?room="+docsFileID, alice.token, "")
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("GET asset: status %d, want 422", rec.Code)
	}
	if err := s.rooms.Shutdown(context.Background()); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}
	if !bytes.Equal(s.hostFile(), junk) || s.docsPutCount() != 0 {
		t.Fatal("the server changed an invalid file on the host")
	}
}

func TestDocsLazyLoadByAnAssetGetBeforeAnyFileGet(t *testing.T) {
	s := newStack(t)
	asset := png(60)
	s.setHostFile(docsArchive(t, refs(docsfile.AssetID(asset)), asset))
	bob := s.launchDocs("bob")
	rec := s.do(http.MethodGet, "/api/assets/"+docsfile.AssetID(asset)+"?room="+docsFileID, bob.token, "")
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), asset) {
		t.Fatalf("GET asset first: status %d", rec.Code)
	}
	if rec.Header().Get("Content-Security-Policy") != "default-src 'none'; sandbox" {
		t.Errorf("Content-Security-Policy = %q", rec.Header().Get("Content-Security-Policy"))
	}
}

// A session with another editor than the room is refused.
func TestDocsRoomEditorIsFixed(t *testing.T) {
	s := newStack(t)
	alice := s.launchDocs("alice")
	if rec := s.do(http.MethodGet, "/api/file", alice.token, ""); rec.Code != http.StatusOK {
		t.Fatalf("GET /api/file: status %d", rec.Code)
	}
	sessions, err := session.New([]byte(s.secret))
	if err != nil {
		t.Fatal(err)
	}
	mdToken, err := sessions.Mint(session.MintParams{
		FileID: docsFileID, WOPISrc: alice.src, UserID: "alice", UserName: "Alice", CanWrite: true,
		AccessToken: alice.access, Editor: "md", ExpiresAt: time.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ method, target string }{
		{http.MethodGet, "/api/file"},
		{http.MethodPut, "/api/file?pos=0&n=1&epoch=" + strings.Repeat("0", 32)},
		{http.MethodGet, "/api/file/conflict"},
		{http.MethodPost, "/api/assets"},
		{http.MethodGet, "/api/assets/" + strings.Repeat("a", 32)},
	} {
		rec := s.do(tc.method, tc.target, mdToken, "{}")
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), `"editor-mismatch"`) {
			t.Errorf("%s %s with the other editor: status %d, body %s, want 409 editor-mismatch", tc.method, tc.target, rec.Code, rec.Body.String())
		}
	}
	if rec := s.do(http.MethodGet, "/api/file", alice.token, ""); rec.Code != http.StatusOK {
		t.Fatalf("GET /api/file of the docs session: status %d", rec.Code)
	}
}
