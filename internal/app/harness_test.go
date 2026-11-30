package app_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/app"
	"github.com/zeylos/blocknote-wopi/internal/fakehost"
	"github.com/zeylos/blocknote-wopi/internal/peers"
	"github.com/zeylos/blocknote-wopi/internal/proof"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/room"
)

// harnessHostURL is the address of the shared fake host. The transport of each
// app routes every call to the host in process, so nothing listens on it.
const harnessHostURL = "http://127.0.0.1:9"

// hostTransport sends the WOPI calls of one app to the shared host. After cut
// it fails each call, as a host that nobody reaches: the app that was dropped
// cannot touch the host any more.
type hostTransport struct {
	host http.Handler
	cut  atomic.Bool
}

func (h *hostTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if h.cut.Load() {
		return nil, errors.New("harness: this app was dropped")
	}
	rec := httptest.NewRecorder()
	h.host.ServeHTTP(rec, req)
	return rec.Result(), nil
}

// harness builds the real app (relay, room Manager, file API) against one fake
// host that outlives the app. drop and start make a restart with no process:
// the host keeps its files, tokens, and locks.
type harness struct {
	t       *testing.T
	host    *fakehost.Host
	hostMux *http.ServeMux
	cur     *instance
	// window is the restore window of each app that start builds. The default is zero: the window is off.
	window time.Duration
	// relayTuning is the JSON of BLOCKNOTE_WOPI_FAKE_RELAY for each app that start builds.
	relayTuning string
}

// instance is one app object with its own socket for the relay clients.
type instance struct {
	t         *testing.T
	svc       *app.Service
	srv       *http.Server
	mux       http.Handler
	rooms     *room.Manager
	sock      *relaytest.Server
	transport *hostTransport
	// wopiSrc is the WOPISrc of the last launch.
	wopiSrc string
	// rep, ticks, and polled are set for a replica of a cluster.
	rep    *replica
	ticks  chan time.Time
	polled chan struct{}
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	host := fakehost.New()
	mux := http.NewServeMux()
	host.Mount(mux, harnessHostURL)
	return &harness{t: t, host: host, hostMux: mux}
}

// replica makes an app one replica of a cluster. Its peers come from a file, and the test decides
// when a poll runs with tick.
type replica struct {
	// self is the URL of the replica. peersFile is the path of its peer list.
	self, peersFile string
	// router sends the requests that the replica forwards to the other replicas.
	router *relaytest.Router
}

// start builds a new app against the shared host. The session secret and the
// configuration stay the same, so the session tokens of the old app stay valid.
func (h *harness) start() *instance { return h.startWith(nil) }

// startWith is start for a replica of a cluster. It returns after the first poll of the peers.
func (h *harness) startWith(rep *replica) *instance {
	h.t.Helper()
	t := h.t
	t.Setenv("BLOCKNOTE_WOPI_FAKE_HOST_URL", harnessHostURL)
	cfg := testFakeHostConfig(t)
	cfg.ProofKeyPath = t.TempDir() + "/proof-key.pem"
	cfg.RestoreWindow = h.window
	if h.relayTuning != "" {
		t.Setenv("BLOCKNOTE_WOPI_FAKE_RELAY", h.relayTuning)
	}
	proofKeys, err := proof.Load(cfg)
	if err != nil {
		t.Fatalf("proof.Load() error = %v", err)
	}
	in := &instance{t: t, transport: &hostTransport{host: h.hostMux}}
	if rep != nil {
		in.rep = rep
		in.ticks = make(chan time.Time)
		in.polled = make(chan struct{}, 64)
		t.Setenv("BLOCKNOTE_WOPI_FAKE_PEERS", rep.peersFile)
		cfg.PeerSelf = rep.self
		app.SetPeerTransport(t, rep.router)
		app.SetPeerOptions(t, peers.WithTicks(in.ticks), peers.WithAfterPoll(func() { in.polled <- struct{}{} }))
	}
	app.SetRoomManagerHook(t, func(m *room.Manager) { in.rooms = m })
	app.SetWOPIHTTPClient(t, &http.Client{
		Transport:     in.transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	})
	staticFS := fstest.MapFS{
		"index.html": {Data: []byte(`<script type="application/json" id="mw-config">{}</script>`)},
	}
	in.svc, err = app.NewService(cfg, staticFS, proofKeys)
	if err != nil {
		t.Fatalf("NewService() error = %v", err)
	}
	in.srv = in.svc.Server
	in.mux = in.srv.Handler
	in.sock = relaytest.Serve(t, in.mux)
	t.Cleanup(func() { in.close() })
	h.cur = in
	if rep != nil {
		in.waitPolled()
	}
	return in
}

// waitPolled waits until a poll of the peers ended.
func (in *instance) waitPolled() {
	in.t.Helper()
	select {
	case <-in.polled:
	case <-time.After(5 * time.Second):
		in.t.Fatal("the peer poll did not end")
	}
}

// tick runs one poll of the peers and waits until it ended. The change hooks of the poll have
// run then, but a handoff that a hook started can still run.
func (in *instance) tick() {
	in.t.Helper()
	select {
	case in.ticks <- time.Now():
	case <-time.After(5 * time.Second):
		in.t.Fatal("the poll loop takes no tick")
	}
	in.waitPolled()
}

// setPeers writes the peer list of the replica. The next poll reads it.
func (in *instance) setPeers(urls ...string) {
	in.t.Helper()
	if err := os.WriteFile(in.rep.peersFile, []byte(strings.Join(urls, "\n")+"\n"), 0o600); err != nil {
		in.t.Fatal(err)
	}
}

// confirmPeers writes the peer list and runs two polls, so that the replica acts on it.
func (in *instance) confirmPeers(urls ...string) {
	in.t.Helper()
	in.setPeers(urls...)
	in.tick()
	in.tick()
}

func (in *instance) close() {
	in.transport.cut.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = in.svc.Shutdown(ctx)
}

// drop ends the current app as a crash does: no call reaches the host after
// this point, so the host keeps the lock and the bytes of its last save.
func (h *harness) drop() {
	h.t.Helper()
	h.cur.close()
}

// launch returns the WOPI access token and the session token of user for f-local.
func (in *instance) launch(h *harness, user string) (access, sessionToken string) {
	in.t.Helper()
	access, wopiSrc := fakeLaunch(in.t, h.hostMux, user)
	in.wopiSrc = wopiSrc
	sessionToken, fileID := realLaunchTTL(in.t, in.mux, access, wopiSrc, time.Hour)
	if fileID != "f-local" {
		in.t.Fatalf("launched fileID = %q, want f-local", fileID)
	}
	return access, sessionToken
}

func (in *instance) do(method, target, bearer, body string) *httptest.ResponseRecorder {
	in.t.Helper()
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	in.mux.ServeHTTP(rec, req)
	return rec
}

func (in *instance) dial(name string) *relaytest.Conn {
	in.t.Helper()
	return relaytest.Dial(in.t, in.sock.Client, "ws://relay/ws?room=f-local", name)
}

// seed joins a writer to the empty room and runs the seed with the file of the host.
// It returns the connection and the epoch.
func (in *instance) seed(name, sessionToken string) (*relaytest.Conn, string) {
	in.t.Helper()
	c := in.dial(name)
	c.Join(sessionToken)
	w := relaytest.Expect[relaytest.Welcome](c)
	if !w.CanWrite || w.State != relaytest.StateWaiting {
		in.t.Fatalf("%s: WELCOME %+v, want a writer in state waiting", name, w)
	}
	relaytest.Expect[relaytest.SeedRequest](c)
	rec := in.do(http.MethodGet, "/api/file", sessionToken, "")
	if rec.Code != http.StatusOK {
		in.t.Fatalf("GET /api/file: status %d, body: %s", rec.Code, rec.Body.String())
	}
	c.Update(rec.Body.Bytes())
	c.Seeded()
	relaytest.Wait[relaytest.Synced](c, nil)
	return c, w.Epoch
}

func (h *harness) waitHostContent(want string) {
	h.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if got, _ := h.host.WOPI().Content("f-local"); string(got) == want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	got, _ := h.host.WOPI().Content("f-local")
	h.t.Fatalf("the host file holds %q, want %q", got, want)
}

func TestHarnessRestartKeepsTheHostFileAndLock(t *testing.T) {
	h := newHarness(t)
	first := h.start()
	_, alice := first.launch(h, "alice")
	h.host.WOPI().Overwrite("f-local", []byte("# host\n"))

	a, epoch := first.seed("a", alice)
	_, carol := first.launch(h, "carol")
	b := first.dial("b")
	b.Join(carol)
	relaytest.Expect[relaytest.Welcome](b)
	relaytest.Wait[relaytest.Synced](b, nil)

	a.Update([]byte("edit a"))
	relaytest.Wait[relaytest.Entry](b, nil)
	b.Update([]byte("edit b"))
	relaytest.Wait[relaytest.Entry](a, nil)

	if rec := first.do(http.MethodPut, "/api/file?pos=0&n=1&epoch="+epoch, alice, "# saved\n"); rec.Code != http.StatusNoContent {
		t.Fatalf("PUT /api/file: status %d, body: %s", rec.Code, rec.Body.String())
	}
	h.waitHostContent("# saved\n")
	lock, _ := h.host.WOPI().Lock("f-local")
	if lock == "" {
		t.Fatal("the host holds no lock after a save")
	}

	h.drop()
	if got, _ := h.host.WOPI().Content("f-local"); string(got) != "# saved\n" {
		t.Fatalf("host file after the drop = %q, want the saved bytes", got)
	}
	if got, _ := h.host.WOPI().Lock("f-local"); got != lock {
		t.Fatalf("host lock after the drop = %q, want %q", got, lock)
	}

	second := h.start()
	c, newEpoch := second.seed("c", alice)
	if newEpoch == epoch {
		t.Fatal("the new app reuses the epoch of the dropped app")
	}
	c.Update([]byte("after restart"))
	relaytest.Wait[relaytest.Ack](c, nil)
	if rec := second.do(http.MethodPut, "/api/file?pos=0&n=1&epoch="+newEpoch, alice, "# again\n"); rec.Code != http.StatusNoContent {
		t.Fatalf("PUT /api/file on the new app: status %d, body: %s", rec.Code, rec.Body.String())
	}
	h.waitHostContent("# again\n")
}
