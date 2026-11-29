package app

import (
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/relay"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

type orderLog struct {
	mu sync.Mutex
	ev []string
}

func (o *orderLog) add(s string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.ev = append(o.ev, s)
}

func (o *orderLog) list() []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return slices.Clone(o.ev)
}

func (o *orderLog) Observe(c session.Claims)          { o.add("observe " + c.FileID + " " + c.UserID) }
func (o *orderLog) OnJoin(file, user string, _ bool)  { o.add("join " + file + " " + user) }
func (o *orderLog) OnLeave(file, user string, _ bool) { o.add("leave " + file + " " + user) }

func joinObserveSetup(t *testing.T, owns func(string) bool, mod ...func(*relay.Config)) (*orderLog, *session.Manager, *relaytest.Server) {
	t.Helper()
	sessions, err := session.New([]byte("a test secret with enough entropy"))
	if err != nil {
		t.Fatal(err)
	}
	log := &orderLog{}
	cfg := relay.DefaultConfig()
	cfg.Editors = editors.Schemas()
	for _, m := range mod {
		m(&cfg)
	}
	rel := relay.New(cfg, sessionVerifier{sessions: sessions, owns: owns, observer: log},
		relay.WithRoomEvents(log), relay.WithOwnershipCheck(owns))
	t.Cleanup(rel.Close)
	return log, sessions, relaytest.Serve(t, rel.Handler())
}

func mintJoinToken(t *testing.T, sessions *session.Manager, file, user string) string {
	t.Helper()
	tok, err := sessions.Mint(session.MintParams{
		FileID: file, WOPISrc: "https://drive.example/files/" + file, UserID: user, UserName: user,
		CanWrite: true, AccessToken: "wopi-token", ExpiresAt: time.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	return tok
}

// A client sends JOIN before any HTTP call. The room Manager must know the
// session before the relay reports the join, or its live user count is too low.
func TestJoinRegistersTheSessionBeforeOnJoin(t *testing.T) {
	log, sessions, srv := joinObserveSetup(t, func(string) bool { return true })
	c := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "alice")
	c.Join(mintJoinToken(t, sessions, "f1", "alice"))
	relaytest.Expect[relaytest.Welcome](c)

	want := []string{"observe f1 alice", "join f1 alice"}
	if got := log.list(); !slices.Equal(got, want) {
		t.Fatalf("events %v, want %v", got, want)
	}
}

func TestJoinOfAFileOfAnotherReplicaIsNotObserved(t *testing.T) {
	log, sessions, srv := joinObserveSetup(t, func(string) bool { return false })
	c := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "alice")
	c.Join(mintJoinToken(t, sessions, "f1", "alice"))
	c.WantClose(websocket.StatusCode(4421))
	if got := log.list(); len(got) != 0 {
		t.Fatalf("events %v, want none: a replica that does not own the file must not create a room", got)
	}
}

func TestJoinWithABadTokenIsNotObserved(t *testing.T) {
	log, _, srv := joinObserveSetup(t, func(string) bool { return true })
	c := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "mallory")
	c.Join("not a session token")
	c.WantClose(websocket.StatusCode(4401))
	if got := log.list(); len(got) != 0 {
		t.Fatalf("events %v, want none", got)
	}
}

// A JOIN that the relay refuses must not register the session: the room
// Manager would take the WOPI lock for a user that never joined.
func TestRefusedJoinIsNotObserved(t *testing.T) {
	tests := []struct {
		name   string
		editor string
		schema uint64
		code   websocket.StatusCode
	}{
		{"unknown editor", "unknown-editor", 1, 4409},
		{"schema zero", "md", 0, 4426},
		{"schema too high", "md", editors.Schemas()["md"] + 1, 4426},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			log, sessions, srv := joinObserveSetup(t, func(string) bool { return true })
			c := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "alice")
			c.JoinAs(mintJoinToken(t, sessions, "f1", "alice"), tt.editor, tt.schema)
			c.WantClose(tt.code)
			if got := log.list(); len(got) != 0 {
				t.Fatalf("events %v, want none", got)
			}
		})
	}
}

func TestJoinOfAFullRoomIsNotObserved(t *testing.T) {
	log, sessions, srv := joinObserveSetup(t, func(string) bool { return true },
		func(c *relay.Config) { c.MaxConnsPerRoom = 1 })
	first := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "alice")
	first.Join(mintJoinToken(t, sessions, "f1", "alice"))
	relaytest.Expect[relaytest.Welcome](first)

	second := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "bob")
	second.Join(mintJoinToken(t, sessions, "f1", "bob"))
	second.WantClose(websocket.StatusCode(1013))

	want := []string{"observe f1 alice", "join f1 alice"}
	if got := log.list(); !slices.Equal(got, want) {
		t.Fatalf("events %v, want %v", got, want)
	}
}
