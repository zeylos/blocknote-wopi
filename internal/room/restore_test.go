package room

import (
	"context"
	"errors"
	"strconv"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

type restoreFixture struct {
	t      *testing.T
	client *fakeClient
	clock  *fakeClock
	m      *Manager
}

func newRestoreFixture(t *testing.T) *restoreFixture {
	t.Helper()
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	return &restoreFixture{t: t, client: client, clock: clock, m: newTestManager(client, clock)}
}

// hostIs sets the version that CheckFileInfo answers.
func (f *restoreFixture) hostIs(version int) {
	f.client.mu.Lock()
	defer f.client.mu.Unlock()
	f.client.nextVersion = version
}

func (f *restoreFixture) verify(claim RestoreClaim) string {
	f.t.Helper()
	got, err := f.m.VerifyRestore(context.Background(), testWopiSrc, "f-1", "tok-a", claim)
	if err != nil {
		f.t.Fatalf("VerifyRestore error %v, want a decision", err)
	}
	return got
}

func (f *restoreFixture) open() {
	observe(f.m, testWopiSrc, "f-1", "alice", "tok-a", true, f.clock.Now().Add(time.Hour))
}

// save pushes a document and runs the save. It returns the host version that the save wrote.
func (f *restoreFixture) save(meta fileapi.DocumentMeta) string {
	f.t.Helper()
	return f.saveDoc("doc", meta)
}

func (f *restoreFixture) saveDoc(doc string, meta fileapi.DocumentMeta) string {
	f.t.Helper()
	meta.UserID = "alice"
	if err := f.m.PutDocument(testWopiSrc, []byte(doc), meta); err != nil {
		f.t.Fatal(err)
	}
	f.m.evaluateAll()
	f.client.mu.Lock()
	defer f.client.mu.Unlock()
	return f.client.versionLocked()
}

// closeRoom runs the final save and deletes the room of the Manager.
func (f *restoreFixture) closeRoom() {
	f.t.Helper()
	f.m.OnJoin("f-1", "alice", true)
	f.m.OnLeave("f-1", "alice", true)
	f.clock.Advance(closeGrace)
	f.m.evaluateAll()
	f.m.mu.Lock()
	defer f.m.mu.Unlock()
	if len(f.m.rooms) != 0 {
		f.t.Fatal("the room is not deleted")
	}
}

var claimV1 = RestoreClaim{Epoch: "E1", Instance: "I1", Next: 5, HostVersion: "1"}

func TestVerifyRestoreRule3NeedsTheVersionOfTheHost(t *testing.T) {
	f := newRestoreFixture(t)
	f.hostIs(1)
	if got := f.verify(claimV1); got != "1" {
		t.Fatalf("verified %q, want the host version 1", got)
	}
	f.hostIs(2)
	if got := f.verify(claimV1); got != "" {
		t.Fatalf("verified %q for a changed host file, want a refusal", got)
	}
}

func TestVerifyRestoreRefusesAnIncompleteClaimOrAnUnusableToken(t *testing.T) {
	f := newRestoreFixture(t)
	f.hostIs(1)
	c := claimV1
	c.HostVersion = ""
	if got := f.verify(c); got != "" {
		t.Fatalf("no host version: verified %q", got)
	}
	c = claimV1
	c.Epoch = ""
	if got := f.verify(c); got != "" {
		t.Fatalf("no epoch: verified %q", got)
	}
	if got, _ := f.m.VerifyRestore(context.Background(), testWopiSrc, "f-1", "", claimV1); got != "" {
		t.Fatalf("no token: verified %q", got)
	}
	f.client.reject("tok-a")
	if got := f.verify(claimV1); got != "" {
		t.Fatalf("rejected token: verified %q", got)
	}
}

func TestVerifyRestoreReportsAnErrorWhenTheHostFails(t *testing.T) {
	f := newRestoreFixture(t)
	f.hostIs(1)
	for name, err := range map[string]error{
		"503":     errHost503,
		"429":     wopiclient.HTTPError{Op: "fake", Status: 429},
		"proof":   wopiclient.ErrProofRejected{},
		"network": errors.New("connection reset"),
		"timeout": context.DeadlineExceeded,
	} {
		f.client.failNext(opCheck, 1, err)
		if got, gotErr := f.m.VerifyRestore(context.Background(), testWopiSrc, "f-1", "tok-a", claimV1); got != "" || gotErr == nil {
			t.Errorf("%s: got %q, %v, want no version and an error", name, got, gotErr)
		}
	}
}

func TestVerifyRestoreRefusesWithNoErrorWhenTheHostAnswersNo(t *testing.T) {
	f := newRestoreFixture(t)
	f.hostIs(1)
	for name, err := range map[string]error{
		"401":      wopiclient.ErrTokenRejected{},
		"403":      wopiclient.ErrNoWriteAccess{},
		"404":      wopiclient.ErrNotFound{},
		"413":      wopiclient.ErrTooLarge{},
		"other4xx": wopiclient.HTTPError{Op: "fake", Status: 410},
	} {
		f.client.failNext(opCheck, 1, err)
		if got, gotErr := f.m.VerifyRestore(context.Background(), testWopiSrc, "f-1", "tok-a", claimV1); got != "" || gotErr != nil {
			t.Errorf("%s: got %q, %v, want a refusal with no error", name, got, gotErr)
		}
	}
}

func TestVerifyRestoreRefusesWhenTheTokenCannotWrite(t *testing.T) {
	f := newRestoreFixture(t)
	f.hostIs(1)
	f.client.cannotWriteInfo["tok-a"] = true
	if got := f.verify(claimV1); got != "" {
		t.Fatalf("a token that cannot write: verified %q", got)
	}
}

func TestVerifyRestoreRule1ComparesTheDocumentOfTheManager(t *testing.T) {
	tests := []struct {
		name string
		meta fileapi.DocumentMeta
		want bool
	}{
		{"same epoch and instance, position below next", fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 4}, true},
		{"same epoch and instance, position equal to next", fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 5}, true},
		{"position above next", fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 6}, false},
		{"other epoch", fileapi.DocumentMeta{Epoch: "E2", Instance: "I1", Pos: 1}, false},
		{"other instance", fileapi.DocumentMeta{Epoch: "E1", Instance: "I2", Pos: 1}, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f := newRestoreFixture(t)
			f.client.failNext(opPut, 100, errHost503) // the document stays in the Manager, dirty
			f.open()
			f.save(tt.meta)
			f.hostIs(1)
			got := f.verify(claimV1)
			if (got != "") != tt.want {
				t.Fatalf("verified %q, want a pass: %v", got, tt.want)
			}
		})
	}
}

func TestVerifyRestoreRule2RefusesAConflictAndAReload(t *testing.T) {
	f := newRestoreFixture(t)
	f.open()
	f.hostIs(1)
	if got := f.verify(claimV1); got != "1" {
		t.Fatalf("before the conflict: verified %q", got)
	}
	f.m.mu.Lock()
	rs := f.m.rooms[testWopiSrc]
	rs.conflict = true
	f.m.mu.Unlock()
	if got := f.verify(claimV1); got != "" {
		t.Fatalf("a room in conflict: verified %q", got)
	}
	f.m.mu.Lock()
	rs.conflict, rs.reloading = false, true
	f.m.mu.Unlock()
	if got := f.verify(claimV1); got != "" {
		t.Fatalf("a room that reloads: verified %q", got)
	}
}

// The final save of a room that ended gave the version 2. No page got the event, so the pages come back with 1.
func TestVerifyRestoreRule3bAcceptsTheVersionOfTheLastSaveAfterTheRoomEnded(t *testing.T) {
	f := newRestoreFixture(t)
	f.open()
	f.hostIs(1)
	version := f.save(fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 4, Full: true})
	if version != "2" {
		t.Fatalf("saved version %q, want 2", version)
	}
	f.closeRoom()
	if got := f.verify(claimV1); got != "2" {
		t.Fatalf("verified %q, want the version of the record (2)", got)
	}
}

func TestVerifyRestoreRule3bRefusesARecordThatTheClaimDoesNotCover(t *testing.T) {
	tests := []struct {
		name  string
		meta  fileapi.DocumentMeta
		claim func(*RestoreClaim)
	}{
		{"position above next", fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 6, Full: true}, nil},
		{"other epoch", fileapi.DocumentMeta{Epoch: "E2", Instance: "I1", Pos: 4, Full: true}, nil},
		{"other instance", fileapi.DocumentMeta{Epoch: "E1", Instance: "I2", Pos: 4, Full: true}, nil},
		{"push with an update that waited for an ACK", fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 4}, nil},
		{
			"the claim names the version of the record and a slow page",
			fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 40, Full: true},
			func(c *RestoreClaim) { c.HostVersion, c.Next = "2", 25 },
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f := newRestoreFixture(t)
			f.open()
			f.hostIs(1)
			f.save(tt.meta)
			f.closeRoom()
			c := claimV1
			if tt.claim != nil {
				tt.claim(&c)
			}
			if got := f.verify(c); got != "" {
				t.Fatalf("verified %q, want a refusal", got)
			}
		})
	}
}

func TestVerifyRestoreRule3bNeedsTheHostFileToBeTheOneThatTheServerWrote(t *testing.T) {
	f := newRestoreFixture(t)
	f.open()
	f.hostIs(1)
	f.save(fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 4, Full: true})
	f.closeRoom()
	f.hostIs(7)
	if got := f.verify(claimV1); got != "" {
		t.Fatalf("verified %q for a host file that changed after the save", got)
	}
}

func TestVerifyRestoreUsesTheNewestRecord(t *testing.T) {
	f := newRestoreFixture(t)
	f.open()
	f.hostIs(1)
	f.saveDoc("doc 1", fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 4, Full: true})
	f.clock.Advance(2 * time.Minute)
	f.saveDoc("doc 2", fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 5, Full: true})
	f.closeRoom()
	if got := f.verify(claimV1); got != "3" {
		t.Fatalf("verified %q, want the version of the second save (3)", got)
	}
}

func TestLastSaveRecordsAreLimitedInNumberAndInTime(t *testing.T) {
	m := newTestManager(newFakeClient(), newFakeClock(time.Unix(0, 0)))
	base := time.Unix(1000, 0)
	m.mu.Lock()
	for i := 0; i < lastSaveLimit+5; i++ {
		m.noteLastSaveLocked(lastSave{fileID: "f" + strconv.Itoa(i), version: "v", at: base})
	}
	n := len(m.saves)
	_, oldest := m.lastSaveLocked("f0", base)
	_, fifth := m.lastSaveLocked("f5", base)
	_, newest := m.lastSaveLocked("f"+strconv.Itoa(lastSaveLimit+4), base)
	m.mu.Unlock()
	if n != lastSaveLimit || m.saveOrder.Len() != lastSaveLimit {
		t.Fatalf("%d records (%d in the list), want %d", n, m.saveOrder.Len(), lastSaveLimit)
	}
	if oldest || !fifth || !newest {
		t.Fatalf("the oldest record is kept: %v, the sixth: %v, the newest: %v; want false, true, true", oldest, fifth, newest)
	}
}

func TestLastSaveRecordOfAFileMovesToTheEndWhenTheFileSavesAgain(t *testing.T) {
	m := newTestManager(newFakeClient(), newFakeClock(time.Unix(0, 0)))
	base := time.Unix(1000, 0)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.noteLastSaveLocked(lastSave{fileID: "first", version: "v1", at: base})
	for i := 0; i < lastSaveLimit-1; i++ {
		m.noteLastSaveLocked(lastSave{fileID: "f" + strconv.Itoa(i), version: "v", at: base})
	}
	m.noteLastSaveLocked(lastSave{fileID: "first", version: "v2", at: base})
	m.noteLastSaveLocked(lastSave{fileID: "extra", version: "v", at: base})
	rec, ok := m.lastSaveLocked("first", base)
	if !ok || rec.version != "v2" {
		t.Fatalf("record of the first file %+v (kept %v), want version v2", rec, ok)
	}
	if _, ok := m.lastSaveLocked("f0", base); ok {
		t.Fatal("the oldest record is kept, want it out")
	}
}

func TestLastSaveRecordExpiresAfter24Hours(t *testing.T) {
	m := newTestManager(newFakeClient(), newFakeClock(time.Unix(0, 0)))
	base := time.Unix(1000, 0)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.noteLastSaveLocked(lastSave{fileID: "a", version: "v", at: base})
	if _, ok := m.lastSaveLocked("a", base.Add(lastSaveTTL)); !ok {
		t.Fatal("the record is gone at exactly 24 h, want it kept")
	}
	if _, ok := m.lastSaveLocked("a", base.Add(lastSaveTTL+time.Second)); ok {
		t.Fatal("the record is kept after 24 h")
	}
	m.noteLastSaveLocked(lastSave{fileID: "old", version: "v", at: base})
	m.noteLastSaveLocked(lastSave{fileID: "new", version: "v", at: base.Add(lastSaveTTL + time.Minute)})
	if _, ok := m.saves["old"]; ok {
		t.Fatal("a new record leaves an expired one in the map")
	}
}

func TestNoteRestoreGivesTheBaseVersionOfTheSaveCheck(t *testing.T) {
	f := newRestoreFixture(t)
	f.open()
	f.m.NoteRestore("f-1", "E1", "5")
	f.hostIs(6)
	f.save(fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 1})
	if f.client.putCount() != 0 || !f.m.Conflict(testWopiSrc) {
		t.Fatalf("puts %d, conflict %v: a host file that changed after the restore must give a conflict", f.client.putCount(), f.m.Conflict(testWopiSrc))
	}
}

func TestSaveAfterARestoreRunsWhenTheHostVersionIsTheBase(t *testing.T) {
	f := newRestoreFixture(t)
	f.open()
	f.m.NoteRestore("f-1", "E1", "5")
	f.hostIs(5)
	f.save(fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 1})
	if f.client.putCount() != 1 {
		t.Fatalf("puts %d, want 1", f.client.putCount())
	}
}

func TestNoteRestoreOfAnUnknownFileChangesNothing(t *testing.T) {
	f := newRestoreFixture(t)
	f.m.NoteRestore("nobody", "E1", "5")
	f.m.mu.Lock()
	defer f.m.mu.Unlock()
	if len(f.m.rooms) != 0 {
		t.Fatal("NoteRestore made a room")
	}
}

func TestAssetAddedAfterASaveMakesTheNextSaveWriteAgain(t *testing.T) {
	client := newFakeClient()
	clock := newFakeClock(time.Unix(0, 0))
	m := newDocsManager(client, clock)
	observeEditor(m, testWopiSrc, "f-1", "alice", "tok-a", editors.Docs, clock.Now().Add(time.Hour))
	a, b := pngAsset(10), pngAsset(30)
	claims := docsClaims(testWopiSrc, "f-1", editors.Docs)
	store := m.AssetStore(claims)
	if _, err := store.Add(a, 1<<20); err != nil {
		t.Fatal(err)
	}
	mustPutDocument(t, m, docWith(a.ID, b.ID))
	m.evaluateAll()
	clock.Advance(time.Minute)
	puts := client.putCount()
	if _, err := store.Add(b, 1<<20); err != nil {
		t.Fatal(err)
	}
	m.AssetAdded(claims)
	clock.Advance(time.Minute)
	m.evaluateAll()
	if got := client.putCount(); got != puts+1 {
		t.Fatalf("PutFile count %d after an asset, want %d", got, puts+1)
	}
}

func TestAssetAddedWithNoPushedDocumentWritesNothing(t *testing.T) {
	f := newRestoreFixture(t)
	f.hostIs(1)
	f.open()
	f.m.AssetAdded(docsClaims(testWopiSrc, "f-1", ""))
	f.m.mu.Lock()
	dirty := f.m.rooms[testWopiSrc].dirty
	f.m.mu.Unlock()
	if dirty {
		t.Fatal("a room with no pushed document is dirty after an asset upload")
	}
	f.clock.Advance(time.Minute)
	f.m.evaluateAll()
	if got := f.client.putCount(); got != 0 {
		t.Fatalf("PutFile count %d, want 0: no edit, no write", got)
	}
}

func TestVerifyRestoreRule3PassesWhenTheRecordIsOfAnotherInstance(t *testing.T) {
	f := newRestoreFixture(t)
	f.open()
	v := f.save(fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 10, Full: true})
	f.closeRoom()
	claim := RestoreClaim{Epoch: "E1", Instance: "I2", Next: 1, HostVersion: v}
	if got := f.verify(claim); got != v {
		t.Fatalf("verified %q, want %q: the host file is at the version that the page recorded for its instance", got, v)
	}
	claim.HostVersion = "other"
	if got := f.verify(claim); got != "" {
		t.Fatalf("verified %q for a version that is not the host version, want a refusal", got)
	}
}

func TestSaveOfTheBytesOfTheLastSaveWritesNothingAndSendsTheEvent(t *testing.T) {
	f := newRestoreFixture(t)
	var got []SavedVersion
	f.m.onHostSaved = func(_ string, s SavedVersion) { got = append(got, s) }
	f.open()
	v := f.save(fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 4, Full: true})
	f.clock.Advance(2 * time.Minute)
	v2 := f.save(fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 7, Full: true})
	if f.client.putCount() != 1 || v2 != v {
		t.Fatalf("PutFile count %d, version %q then %q, want one write", f.client.putCount(), v, v2)
	}
	if len(got) != 2 || got[1].Pos != 7 || got[1].Version != v {
		t.Fatalf("events %+v, want a second event at position 7 for the version %q", got, v)
	}
	if d, ok := f.m.Document(testWopiSrc); !ok || d.Dirty {
		t.Fatalf("document %+v, %v: the room must be clean after a save of equal bytes", d, ok)
	}
	f.clock.Advance(2 * time.Minute)
	f.saveDoc("doc 2", fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 8, Full: true})
	if f.client.putCount() != 2 {
		t.Fatalf("PutFile count %d, want 2 for other bytes", f.client.putCount())
	}
}

func TestSaveOfEqualBytesWritesWhenTheHostVersionChanged(t *testing.T) {
	f := newRestoreFixture(t)
	f.open()
	f.save(fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 4, Full: true})
	f.client.hostChanges()
	f.clock.Advance(2 * time.Minute)
	f.save(fileapi.DocumentMeta{Epoch: "E1", Instance: "I1", Pos: 7, Full: true})
	if f.client.putCount() != 1 || !f.m.Conflict(testWopiSrc) {
		t.Fatalf("PutFile count %d, conflict %v, want a conflict and no write", f.client.putCount(), f.m.Conflict(testWopiSrc))
	}
}

func TestNoteRetainedLoadReturnsTheVersionThatTheFileHas(t *testing.T) {
	f := newRestoreFixture(t)
	f.hostIs(1)
	f.open()
	if got := f.m.NoteRetainedLoad(testWopiSrc, "E2"); got != "" {
		t.Fatalf("version %q before any base or save, want none", got)
	}
	f.m.NoteRestore("f-1", "E1", "1")
	if got := f.m.NoteRetainedLoad(testWopiSrc, "E2"); got != "1" {
		t.Fatalf("version %q, want the base version 1", got)
	}
	v := f.save(fileapi.DocumentMeta{Epoch: "E2", Instance: "I1", Pos: 1})
	if got := f.m.NoteRetainedLoad(testWopiSrc, "E3"); got != v {
		t.Fatalf("version %q after a save, want %q", got, v)
	}
	f.m.mu.Lock()
	f.m.rooms[testWopiSrc].keep = keepDecision{active: true}
	f.m.mu.Unlock()
	if got := f.m.NoteRetainedLoad(testWopiSrc, "E4"); got != "" {
		t.Fatalf("version %q after a keep resolve, want none", got)
	}
	if got := f.m.NoteRetainedLoad("nobody", "E4"); got != "" {
		t.Fatalf("version %q for an unknown file, want none", got)
	}
}
