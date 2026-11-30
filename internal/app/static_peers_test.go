package app

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/config"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/peers"
	"github.com/zeylos/blocknote-wopi/internal/proof"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

const staticSecret = "a test secret with enough entropy"

// staticReplica is one service of a cluster that uses the static peer source. Its poll runs only when the
// test calls tick.
type staticReplica struct {
	url    string
	svc    *Service
	ticks  chan time.Time
	polled chan struct{}
	// muted makes GET /healthz answer 500 while the rest of the service works.
	muted     atomic.Bool
	down      bool
	transport *routedTransport
}

func (r *staticReplica) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if r.muted.Load() && req.URL.Path == "/healthz" {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	r.svc.Server.Handler.ServeHTTP(w, req)
}

func (r *staticReplica) tick(t *testing.T) {
	t.Helper()
	r.ticks <- time.Now()
	r.waitPolled(t)
}

func (r *staticReplica) waitPolled(t *testing.T) {
	t.Helper()
	select {
	case <-r.polled:
	case <-time.After(5 * time.Second):
		t.Fatal("the peer poll did not end")
	}
}

func (r *staticReplica) shutdown(t *testing.T) {
	t.Helper()
	if r.down {
		return
	}
	r.down = true
	// The HTTP listener of a stopped service refuses each connection: a request then gets a transport error.
	r.transport.unregister(strings.TrimPrefix(r.url, "http://"))
	// A room that a test fills with PutDocument cannot reach a host, so its flush reports an error.
	_ = r.svc.Shutdown(context.Background())
}

type staticCluster struct {
	reps      []*staticReplica
	transport *routedTransport
}

func staticURL(i int) string { return fmt.Sprintf("http://10.0.0.%d:8080", i+1) }

// startStaticCluster starts n services with the same PEERS list. The first poll of each one finds no peer
// that answers, so each one starts with itself alone. converge then brings the sets together.
func startStaticCluster(t *testing.T, n int) *staticCluster {
	t.Helper()
	urls := make([]string, n)
	for i := range urls {
		urls[i] = staticURL(i)
	}
	list := strings.Join(urls, ",")
	sc := &staticCluster{transport: &routedTransport{}}
	peerTransport = sc.transport
	t.Cleanup(func() { peerTransport = nil })
	wopiHTTPClient = &http.Client{Transport: failingRoundTripper{}}
	t.Cleanup(func() { wopiHTTPClient = nil })
	staticFS := fstest.MapFS{"index.html": {Data: []byte(`<script type="application/json" id="mw-config">{}</script>`)}}

	for i := range n {
		r := &staticReplica{url: urls[i], ticks: make(chan time.Time), polled: make(chan struct{}, 64), transport: sc.transport}
		cfg := config.Config{
			ListenAddr:       ":0",
			PublicURL:        "https://blocknote.example.org",
			SessionSecret:    staticSecret,
			ProofKeyPath:     filepath.Join(t.TempDir(), "proof-key.pem"),
			MaxDocumentBytes: 50 * 1024 * 1024,
			MaxImageBytes:    10 * 1024 * 1024,
			MaxDocsBytes:     100 * 1024 * 1024,
			AppName:          "blocknote",
			Extensions:       []string{"md"},
			Peers:            list,
			PeerSelf:         urls[i],
		}
		keys, err := proof.Load(cfg)
		if err != nil {
			t.Fatalf("proof.Load() error = %v", err)
		}
		peerExtraOptions = []peers.Option{peers.WithTicks(r.ticks), peers.WithAfterPoll(func() { r.polled <- struct{}{} })}
		r.svc, err = NewService(cfg, staticFS, keys)
		peerExtraOptions = nil
		if err != nil {
			t.Fatalf("NewService() error = %v", err)
		}
		t.Cleanup(func() { r.shutdown(t) })
		r.waitPolled(t)
		sc.transport.register(strings.TrimPrefix(urls[i], "http://"), r)
		sc.reps = append(sc.reps, r)
	}
	return sc
}

// converge runs two polls on each replica: a peer is in after one good probe and the second poll confirms the set.
func (sc *staticCluster) converge(t *testing.T) {
	t.Helper()
	sc.tickAll(t)
	sc.tickAll(t)
	for _, r := range sc.reps {
		if got := len(r.svc.cluster.Peers()); got != len(sc.reps) {
			t.Fatalf("replica %s holds %d peers, want %d", r.url, got, len(sc.reps))
		}
	}
}

func (sc *staticCluster) tickAll(t *testing.T) {
	t.Helper()
	for _, r := range sc.reps {
		if !r.down {
			r.tick(t)
		}
	}
}

// fileOwnedBy returns a file id that the replicas map to url when all of them are in.
func (sc *staticCluster) fileOwnedBy(t *testing.T, url string) string {
	t.Helper()
	for i := range 1000 {
		id := fmt.Sprintf("file-%d", i)
		if sc.reps[0].svc.cluster.Owner(id) == url {
			return id
		}
	}
	t.Fatalf("no file id is owned by %s", url)
	return ""
}

type failingRoundTripper struct{}

func (failingRoundTripper) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, errors.New("no host in this test")
}

func staticToken(t *testing.T, fileID, wopiSrc string) string {
	t.Helper()
	sessions, err := session.New([]byte(staticSecret))
	if err != nil {
		t.Fatal(err)
	}
	token, err := sessions.Mint(session.MintParams{
		FileID: fileID, WOPISrc: wopiSrc, UserID: "u1", UserName: "Alice", CanWrite: true,
		AccessToken: "drive-access-token", ExpiresAt: time.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	return token
}

func TestStaticPeersForwardARequestToTheOwner(t *testing.T) {
	sc := startStaticCluster(t, 3)
	sc.converge(t)
	owner, other := sc.reps[1], sc.reps[0]
	fileID := sc.fileOwnedBy(t, owner.url)
	wopiSrc := "https://drive.example/wopi/files/" + fileID
	token := staticToken(t, fileID, wopiSrc)

	const document = "# Title\n"
	if err := owner.svc.rooms.PutDocument(wopiSrc, []byte(document), fileapi.DocumentMeta{FileID: fileID}); err != nil {
		t.Fatalf("PutDocument on the owner: %v", err)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/file?room="+fileID, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	other.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != document {
		t.Fatalf("GET through a replica that does not own the file = %d %q, want the document of the owner", rec.Code, rec.Body.String())
	}
	sc.transport.mu.Lock()
	defer sc.transport.mu.Unlock()
	if !sc.transport.sawHop {
		t.Error("the request did not carry the hop header")
	}
}

func TestStaticPeersDropAReplicaThatFailsItsProbeAndTakeItBackAfterOneGoodProbe(t *testing.T) {
	sc := startStaticCluster(t, 2)
	sc.converge(t)
	a, b := sc.reps[0], sc.reps[1]
	fileID := sc.fileOwnedBy(t, b.url)

	b.muted.Store(true)
	a.tick(t)
	if got := len(a.svc.cluster.Peers()); got != 2 {
		t.Fatalf("peers after one failed probe = %d, want 2", got)
	}
	a.tick(t)
	if got := a.svc.cluster.Owner(fileID); got != a.url {
		t.Fatalf("owner after two failed probes = %q, want %q", got, a.url)
	}
	a.tick(t)

	wopiSrc := "https://drive.example/wopi/files/" + fileID
	if err := a.svc.rooms.PutDocument(wopiSrc, []byte("# held\n"), fileapi.DocumentMeta{FileID: fileID}); err != nil {
		t.Fatalf("PutDocument: %v", err)
	}
	if got := a.svc.rooms.FileIDs(); len(got) != 1 {
		t.Fatalf("the replica holds %v, want the room of the file", got)
	}

	b.muted.Store(false)
	a.tick(t)
	if got := a.svc.cluster.Owner(fileID); got != b.url {
		t.Fatalf("owner after one good probe = %q, want %q", got, b.url)
	}
	if got := a.svc.rooms.FileIDs(); len(got) != 1 {
		t.Fatalf("the handoff ran before the second poll confirmed the set: rooms %v", got)
	}
	a.tick(t)
	waitFor(t, "the handoff of the room that the replica that came back owns", func() bool { return len(a.svc.rooms.FileIDs()) == 0 })
}

func TestStaticPeersTakeTheFilesOfAReplicaThatStopsAfterTwoFailedProbes(t *testing.T) {
	sc := startStaticCluster(t, 3)
	sc.converge(t)
	c := sc.reps[2]
	fileID := sc.fileOwnedBy(t, c.url)

	c.shutdown(t)
	sc.tickAll(t)
	for _, r := range sc.reps[:2] {
		if got := r.svc.cluster.Owner(fileID); got != c.url {
			t.Fatalf("replica %s changed the owner after one failed probe: %q", r.url, got)
		}
	}
	sc.tickAll(t)
	for _, r := range sc.reps[:2] {
		if got := r.svc.cluster.Owner(fileID); got == c.url {
			t.Fatalf("replica %s still maps the file to the replica that stopped", r.url)
		}
		if got := len(r.svc.cluster.Peers()); got != 2 {
			t.Fatalf("replica %s holds %d peers, want 2", r.url, got)
		}
	}
}

func TestHealthzAnswers200AndAStoppedReplicaGivesATransportError(t *testing.T) {
	sc := startStaticCluster(t, 1)
	r := sc.reps[0]
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "ok" {
		t.Fatalf("GET /healthz = %d %q, want 200 ok", rec.Code, rec.Body.String())
	}
	r.shutdown(t)
	req := httptest.NewRequest(http.MethodGet, r.url+"/healthz", nil)
	if _, err := sc.transport.RoundTrip(req); err == nil {
		t.Fatal("GET /healthz of a stopped replica succeeded, want a transport error")
	}
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timeout: %s", what)
}
