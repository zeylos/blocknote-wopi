package app

import (
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/relay"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

type discardLog struct{ files []string }

func (d *discardLog) discard(fileID string) { d.files = append(d.files, fileID) }

func newNotifier(t *testing.T) (*relayNotifier, *discardLog, *relay.Relay) {
	t.Helper()
	cfg := relay.DefaultConfig()
	cfg.Editors = editors.Schemas()
	rel := relay.New(cfg, sessionVerifier{})
	t.Cleanup(rel.Close)
	d := &discardLog{}
	return &relayNotifier{rel: rel, discard: d.discard}, d, rel
}

// The reload flag of the room Manager stays set until the discard function
// runs. No reseed runs for a room that does not exist.
func TestReloadDiscardsWhenTheRelayHasNoRoom(t *testing.T) {
	n, d, _ := newNotifier(t)
	n.ReloadRequired("missing")
	if len(d.files) != 1 || d.files[0] != "missing" {
		t.Fatalf("discard calls %v, want one call for the file", d.files)
	}
}

// A room with no writer is solo: ReseedWith does not run its function.
func TestReloadDiscardsWhenTheRoomIsSolo(t *testing.T) {
	sessions, err := session.New([]byte("a test secret with enough entropy"))
	if err != nil {
		t.Fatal(err)
	}
	cfg := relay.DefaultConfig()
	cfg.Editors = editors.Schemas()
	rel := relay.New(cfg, sessionVerifier{sessions: sessions})
	t.Cleanup(rel.Close)
	srv := relaytest.Serve(t, rel.Handler())
	d := &discardLog{}
	n := &relayNotifier{rel: rel, discard: d.discard}

	c := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "reader")
	reader, err := sessions.Mint(session.MintParams{
		FileID: "f1", WOPISrc: "https://drive.example/files/f1", UserID: "reader", UserName: "reader",
		CanWrite: false, AccessToken: "wopi-token", ExpiresAt: time.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	c.Join(reader)
	w := relaytest.Expect[relaytest.Welcome](c)
	if w.State != relaytest.StateSolo {
		t.Fatalf("WELCOME state %d, want solo", w.State)
	}

	before, _ := rel.RoomInfo("f1")
	n.ReloadRequired("f1")
	if len(d.files) != 1 {
		t.Fatalf("discard calls %v, want one", d.files)
	}
	if after, _ := rel.RoomInfo("f1"); after != before {
		t.Fatalf("room info changed from %+v to %+v: ReloadRequired reseeded a solo room", before, after)
	}
}

// A panic in the reload path must not leave the Manager in the reloading state.
func TestReloadDiscardsWhenTheHookPanics(t *testing.T) {
	n, d, _ := newNotifier(t)
	beforeReseedHook = func(string) { panic("test panic") }
	t.Cleanup(func() { beforeReseedHook = nil })
	func() {
		defer func() { _ = recover() }()
		n.ReloadRequired("f1")
	}()
	if len(d.files) != 1 {
		t.Fatalf("discard calls %v, want one", d.files)
	}
}
