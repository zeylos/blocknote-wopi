package app_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/coder/websocket"

	"github.com/zeylos/blocknote-wopi/internal/app"
	"github.com/zeylos/blocknote-wopi/internal/config"
	"github.com/zeylos/blocknote-wopi/internal/proof"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/room"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

// memTransport sends every request to one handler in the same process.
type memTransport struct{ h atomic.Value }

func (m *memTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	rec := httptest.NewRecorder()
	m.h.Load().(http.Handler).ServeHTTP(rec, req)
	return rec.Result(), nil
}

// stack is one full server with the fake WOPI host. The save loop reaches
// the host through memTransport, and the sockets use a unix socket.
type stack struct {
	t       *testing.T
	secret  string
	mux     http.Handler
	sock    *relaytest.Server
	wopiSrc string
	rooms   *room.Manager
}

func newStack(t *testing.T) *stack {
	t.Helper()
	return newStackWith(t, func(*config.Config) {})
}

func newStackWith(t *testing.T, change func(*config.Config)) *stack {
	t.Helper()
	t.Setenv("BLOCKNOTE_WOPI_FAKE_HOST", "1")
	cfg := testFakeHostConfig(t)
	change(&cfg)
	proofKeys, err := proof.Load(cfg)
	if err != nil {
		t.Fatalf("proof.Load() error = %v", err)
	}
	mt := &memTransport{}
	var rooms *room.Manager
	app.SetRoomManagerHook(t, func(m *room.Manager) { rooms = m })
	app.SetWOPIHTTPClient(t, &http.Client{
		Transport:     mt,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	})
	staticFS := fstest.MapFS{
		"index.html": {Data: []byte(`<script type="application/json" id="mw-config">{}</script>`)},
	}
	srv, err := app.NewServer(cfg, staticFS, proofKeys)
	if err != nil {
		t.Fatalf("NewServer() error = %v", err)
	}
	mt.h.Store(srv.Handler)
	t.Cleanup(func() { _ = srv.Shutdown(t.Context()) })
	s := &stack{t: t, secret: cfg.SessionSecret, mux: srv.Handler, rooms: rooms}
	s.sock = relaytest.Serve(t, srv.Handler)
	return s
}

func (s *stack) do(method, target, bearer, body string) *httptest.ResponseRecorder {
	s.t.Helper()
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	return rec
}

// launch returns the WOPI access token and the session token of user.
func (s *stack) launch(user string, ttl time.Duration) (access, sessionToken string) {
	s.t.Helper()
	access, wopiSrc := fakeLaunch(s.t, s.mux, user)
	s.wopiSrc = wopiSrc
	sessionToken, fileID := realLaunchTTL(s.t, s.mux, access, wopiSrc, ttl)
	if fileID != "f-local" {
		s.t.Fatalf("launched fileID = %q, want f-local", fileID)
	}
	return access, sessionToken
}

func (s *stack) hostURL(access string) string {
	return "/fakewopi/files/f-local/contents?access_token=" + access
}

// putHost writes the first content of the empty host file, without a lock.
func (s *stack) putHost(access string, content string) {
	s.t.Helper()
	req := httptest.NewRequest(http.MethodPost, s.hostURL(access), strings.NewReader(content))
	req.Header.Set("X-WOPI-Override", "PUT")
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		s.t.Fatalf("PutFile on the fake host: status %d, body: %s", rec.Code, rec.Body.String())
	}
}

func (s *stack) hostContent(access string) string {
	s.t.Helper()
	rec := s.do(http.MethodGet, s.hostURL(access), "", "")
	return rec.Body.String()
}

func (s *stack) waitHostContent(access, want string) {
	s.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if s.hostContent(access) == want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	s.t.Fatalf("the host file holds %q, want %q", s.hostContent(access), want)
}

func (s *stack) dial(name string) *relaytest.Conn {
	s.t.Helper()
	return relaytest.Dial(s.t, s.sock.Client, "ws://relay/ws?room=f-local", name)
}

func (s *stack) getFile(sessionToken string) string {
	s.t.Helper()
	rec := s.do(http.MethodGet, "/api/file", sessionToken, "")
	if rec.Code != http.StatusOK {
		s.t.Fatalf("GET /api/file: status %d, body: %s", rec.Code, rec.Body.String())
	}
	return rec.Body.String()
}

func (s *stack) putFile(sessionToken, epoch, body string) int {
	s.t.Helper()
	return s.do(http.MethodPut, "/api/file?pos=0&n=1&epoch="+epoch, sessionToken, body).Code
}

// seed joins a writer to the empty room and runs the seed with the host bytes.
// It returns the connection and the epoch of the new history.
func (s *stack) seed(name, sessionToken string) (*relaytest.Conn, string) {
	s.t.Helper()
	c, epoch, _ := s.seedEvents(name, sessionToken)
	return c, epoch
}

// seedEvents is seed that also returns the events that arrived during the seed.
func (s *stack) seedEvents(name, sessionToken string) (*relaytest.Conn, string, []relaytest.Event) {
	s.t.Helper()
	c := s.dial(name)
	c.Join(sessionToken)
	w := relaytest.Expect[relaytest.Welcome](c)
	if !w.CanWrite || w.State != relaytest.StateWaiting {
		s.t.Fatalf("%s: WELCOME %+v, want a writer in state waiting", name, w)
	}
	sr := relaytest.Expect[relaytest.SeedRequest](c)
	if sr.Gen != w.Gen {
		s.t.Fatalf("%s: SEED_REQUEST gen %d, WELCOME gen %d", name, sr.Gen, w.Gen)
	}
	c.Update([]byte(s.getFile(sessionToken)))
	c.Seeded()
	var events []relaytest.Event
	for synced, syncer := false, false; !synced || !syncer; {
		switch f := c.Next().(type) {
		case relaytest.Synced:
			synced = true
		case relaytest.Role:
			syncer = syncer || f.Syncer
		case relaytest.Event:
			events = append(events, f)
		}
	}
	return c, w.Epoch, events
}

// edit sends one UPDATE after the seed and waits for its ACK. A push of the file
// bytes needs an edit in the history of the room.
// It returns the events that arrived while it waited.
func edit(t *testing.T, c *relaytest.Conn) []relaytest.Event {
	t.Helper()
	c.Update([]byte("edit"))
	var events []relaytest.Event
	for {
		switch f := c.Next().(type) {
		case relaytest.Ack:
			return events
		case relaytest.Event:
			events = append(events, f)
		}
	}
}

// replay reads the entries of a join replay up to SYNCED.
func replay(c *relaytest.Conn) []relaytest.Entry {
	var out []relaytest.Entry
	for {
		switch f := c.Next().(type) {
		case relaytest.Entry:
			out = append(out, f)
		case relaytest.Synced:
			return out
		}
	}
}

func eventNamed(name string) func(relaytest.Event) bool {
	return func(e relaytest.Event) bool { return e.Name == name }
}

func TestFullChainFromLaunchToHostSave(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host bytes\n")

	first, epoch := s.seed("first", alice)

	// A second tab is a second launch: one session token is one page.
	_, aliceTab2 := s.launch("alice", time.Hour)
	second := s.dial("second")
	second.Join(aliceTab2)
	w := relaytest.Expect[relaytest.Welcome](second)
	if w.State != relaytest.StateLive || w.Epoch != epoch {
		t.Fatalf("second WELCOME %+v, want live with epoch %s", w, epoch)
	}
	entries := replay(second)
	if len(entries) != 1 || string(entries[0].Update) != "# host bytes\n" {
		t.Fatalf("second replay = %+v, want the seed of the host bytes", entries)
	}

	first.Update([]byte("edit"))
	e := relaytest.Wait[relaytest.Entry](second, nil)
	if string(e.Update) != "edit" {
		t.Fatalf("second got entry %q, want edit", e.Update)
	}

	if code := s.putFile(alice, epoch, "# new bytes\n"); code != http.StatusNoContent {
		t.Fatalf("PUT /api/file: status %d, want 204", code)
	}
	s.waitHostContent(access, "# new bytes\n")
}

func TestPutFileEpochCheckThroughTheRelay(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")

	if code := s.putFile(alice, strings.Repeat("0", 32), "x"); code != http.StatusConflict {
		t.Fatalf("PUT with no room: status %d, want 409", code)
	}

	c := s.dial("alice")
	c.Join(alice)
	w := relaytest.Expect[relaytest.Welcome](c)
	relaytest.Expect[relaytest.SeedRequest](c)
	if code := s.putFile(alice, w.Epoch, "x"); code != http.StatusConflict {
		t.Fatalf("PUT while the room seeds: status %d, want 409", code)
	}

	c.Update([]byte(s.getFile(alice)))
	c.Seeded()
	relaytest.Wait[relaytest.Synced](c, nil)
	edit(t, c)

	tests := []struct {
		name   string
		target string
		want   int
	}{
		{"absent", "/api/file", http.StatusBadRequest},
		{"malformed", "/api/file?pos=0&n=1&epoch=abc", http.StatusBadRequest},
		{"not hexadecimal", "/api/file?pos=0&n=1&epoch=" + strings.Repeat("g", 32), http.StatusBadRequest},
		{"wrong epoch", "/api/file?pos=0&n=1&epoch=" + strings.Repeat("0", 32), http.StatusConflict},
		{"right epoch", "/api/file?pos=0&n=1&epoch=" + w.Epoch, http.StatusNoContent},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if rec := s.do(http.MethodPut, tt.target, alice, "# saved\n"); rec.Code != tt.want {
				t.Fatalf("status %d, want %d; body: %s", rec.Code, tt.want, rec.Body.String())
			}
		})
	}
	s.waitHostContent(access, "# saved\n")
}

func TestConflictAndReloadReachTheSocketAndReseed(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	s.putHost(access, "# host\n")

	lock := httptest.NewRequest(http.MethodPost, "/fakewopi/files/f-local?access_token="+access, nil)
	lock.Header.Set("X-WOPI-Override", "LOCK")
	lock.Header.Set("X-WOPI-Lock", "some-other-editor-lock")
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, lock)
	if rec.Code != http.StatusOK {
		t.Fatalf("plant a foreign lock: status %d", rec.Code)
	}

	c, epoch, early := s.seedEvents("alice", alice)
	early = append(early, edit(s.t, c)...)
	if code := s.putFile(alice, epoch, "# mine\n"); code != http.StatusNoContent {
		t.Fatalf("PUT /api/file: status %d, want 204", code)
	}

	// The first GET /api/file of the seed can already start the lock and enter the conflict.
	var ev relaytest.Event
	for _, e := range early {
		if e.Name == "conflict-state" {
			ev = e
		}
	}
	if ev.Name == "" {
		ev = relaytest.Wait(c, eventNamed("conflict-state"))
	}
	if ev.Payload != `{"inConflict":true,"saveStalled":false,"reason":"foreign-lock"}` {
		t.Fatalf("conflict-state payload %q, want inConflict true", ev.Payload)
	}
	if got := s.getFile(alice); got != "# mine\n" {
		t.Fatalf("GET /api/file in conflict = %q, want the retained document", got)
	}

	if rec := s.do(http.MethodPost, "/api/file/conflict/resolve", alice, `{"overwrite":false}`); rec.Code != http.StatusNoContent {
		t.Fatalf("resolve: status %d", rec.Code)
	}
	ev = relaytest.Wait(c, eventNamed("conflict-state"))
	if ev.Payload != `{"inConflict":false,"saveStalled":false,"reason":""}` {
		t.Fatalf("second conflict-state payload %q, want inConflict false", ev.Payload)
	}
	ev = relaytest.Wait(c, eventNamed("reload-required"))
	if ev.Payload != `{}` {
		t.Fatalf("reload-required payload %q, want {}", ev.Payload)
	}
	r := relaytest.Wait(c, func(r relaytest.Reset) bool { return r.State == relaytest.StateWaiting })
	if r.Epoch == epoch || r.Epoch == "" {
		t.Fatalf("RESET %+v, want a new epoch (old %s)", r, epoch)
	}
	sr := relaytest.Wait[relaytest.SeedRequest](c, nil)
	if sr.Gen != r.Gen {
		t.Fatalf("SEED_REQUEST gen %d, RESET gen %d", sr.Gen, r.Gen)
	}
	if got := s.getFile(alice); got != "# host\n" {
		t.Fatalf("GET /api/file after the reload = %q, want the host bytes", got)
	}
}

func TestTokenExpiringEventReachesTheSocket(t *testing.T) {
	s := newStack(t)
	_, alice := s.launch("alice", 5*time.Minute)
	c := s.dial("alice")
	c.Join(alice)
	relaytest.Expect[relaytest.Welcome](c)
	s.getFile(alice)

	ev := relaytest.Wait(c, eventNamed("token-expiring"))
	var p struct {
		UserID string `json:"userId"`
	}
	if err := json.Unmarshal([]byte(ev.Payload), &p); err != nil || p.UserID != "alice" {
		t.Fatalf("token-expiring payload %q, want the user id alice", ev.Payload)
	}
}

func TestSocketClosesWhenTheSessionExpires(t *testing.T) {
	s := newStack(t)
	sessions, err := session.New([]byte(s.secret))
	if err != nil {
		t.Fatal(err)
	}
	// The JWT exp claim has a precision of one second.
	token, err := sessions.Mint(session.MintParams{
		FileID: "f-local", WOPISrc: "https://drive.example/files/f-local", UserID: "u1", UserName: "U",
		CanWrite: true, AccessToken: "wopi-token", ExpiresAt: time.Now().Add(2500 * time.Millisecond),
	})
	if err != nil {
		t.Fatal(err)
	}

	c := s.dial("u1")
	c.Join(token)
	relaytest.Expect[relaytest.Welcome](c)
	start := time.Now()
	c.WantClose(websocket.StatusCode(4401))
	if time.Since(start) < 500*time.Millisecond {
		t.Fatalf("the socket closed after %v, before the token expired", time.Since(start))
	}
}

func TestReaderCannotSaveAndCannotUpdate(t *testing.T) {
	s := newStack(t)
	access, alice := s.launch("alice", time.Hour)
	_, bob := s.launch("bob", time.Hour)
	s.putHost(access, "# host\n")

	writer, epoch := s.seed("alice", alice)
	relaytest.Wait[relaytest.Event](writer, eventNamed("host-version"))

	if code := s.putFile(bob, epoch, "x"); code != http.StatusForbidden {
		t.Fatalf("reader PUT /api/file: status %d, want 403", code)
	}

	reader := s.dial("bob")
	reader.Join(bob)
	w := relaytest.Expect[relaytest.Welcome](reader)
	if w.CanWrite || w.State != relaytest.StateLive {
		t.Fatalf("reader WELCOME %+v, want a live reader", w)
	}
	if got := replay(reader); len(got) != 1 {
		t.Fatalf("reader replay has %d entries, want 1", len(got))
	}

	reader.Update([]byte("from the reader"))
	writer.Quiet(300 * time.Millisecond)

	late := s.dial("late")
	late.Join(alice)
	relaytest.Expect[relaytest.Welcome](late)
	if got := replay(late); len(got) != 1 || string(got[0].Update) != "# host\n" {
		t.Fatalf("a later join replays %+v, want only the seed", got)
	}
}
