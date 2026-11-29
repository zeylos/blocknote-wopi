package room

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

// reloadFixture builds a Manager in a conflict with a retained document.
func reloadFixture(t *testing.T, opts ...Option) (m *Manager, src string) {
	t.Helper()
	f := newHostFixture(t, time.Hour)
	aliceToken := f.host.MintToken("alice", hostFileID)
	bobToken := f.host.MintToken("bob", hostFileID)
	clock := newFakeClock(time.Unix(0, 0))
	m = newTestManager(f.client, clock, opts...)
	if err := f.client.Lock(context.Background(), f.src, bobToken, "some-other-editor-lock"); err != nil {
		t.Fatalf("simulate a foreign lock: Lock() error = %v", err)
	}
	observe(m, f.src, hostFileID, "alice", aliceToken, true, clock.Now().Add(24*time.Hour))
	mustPutDocumentAs(t, m, f.src, "document-1", "alice")
	m.evaluateAll()
	if !m.Conflict(f.src) {
		t.Fatal("Conflict() = false, want true after the foreign lock 409")
	}
	return m, f.src
}

func TestPutDocumentIsRefusedWhileTheReloadHookRuns(t *testing.T) {
	var m *Manager
	var src string
	var inHook, afterDiscard error
	m, src = reloadFixture(t, WithOnReloadRequired(func(fileID string) {
		inHook = m.PutDocument(src, []byte("stale"), fileapi.DocumentMeta{})
		m.DiscardDocument(fileID)
		afterDiscard = m.PutDocument(src, []byte("new history"), fileapi.DocumentMeta{})
	}))
	if err := m.ResolveConflict(src, false); err != nil {
		t.Fatalf("ResolveConflict(reload) error = %v", err)
	}
	if !errors.Is(inHook, ErrReloading) {
		t.Fatalf("PutDocument in the hook = %v, want ErrReloading", inHook)
	}
	if afterDiscard != nil {
		t.Fatalf("PutDocument after DiscardDocument = %v, want nil", afterDiscard)
	}
}

func TestReloadingFlagEndsWhenTheHookDoesNotDiscard(t *testing.T) {
	m, src := reloadFixture(t, WithOnReloadRequired(func(string) {}))
	if err := m.ResolveConflict(src, false); err != nil {
		t.Fatalf("ResolveConflict(reload) error = %v", err)
	}
	if err := m.PutDocument(src, []byte("x"), fileapi.DocumentMeta{}); err != nil {
		t.Fatalf("PutDocument after the hook returned = %v, want nil", err)
	}
}

func TestReloadingFlagEndsWhenTheHookPanics(t *testing.T) {
	m, src := reloadFixture(t, WithOnReloadRequired(func(string) { panic("test panic") }))
	func() {
		defer func() { _ = recover() }()
		_ = m.ResolveConflict(src, false)
	}()
	if err := m.PutDocument(src, []byte("x"), fileapi.DocumentMeta{}); err != nil {
		t.Fatalf("PutDocument after a panic in the hook = %v, want nil", err)
	}
}

func TestReloadWithNoHookDoesNotSetTheReloadingFlag(t *testing.T) {
	m, src := reloadFixture(t)
	if err := m.ResolveConflict(src, false); err != nil {
		t.Fatalf("ResolveConflict(reload) error = %v", err)
	}
	if err := m.PutDocument(src, []byte("x"), fileapi.DocumentMeta{}); err != nil {
		t.Fatalf("PutDocument with no reload hook = %v, want nil", err)
	}
}

func TestOverwriteDoesNotSetTheReloadingFlag(t *testing.T) {
	m, src := reloadFixture(t, WithOnReloadRequired(func(string) {
		t.Error("the reload hook ran for an overwrite")
	}))
	if err := m.ResolveConflict(src, true); err != nil {
		t.Fatalf("ResolveConflict(overwrite) error = %v", err)
	}
	if err := m.PutDocument(src, []byte("x"), fileapi.DocumentMeta{}); err != nil {
		t.Fatalf("PutDocument after an overwrite = %v, want nil", err)
	}
}
