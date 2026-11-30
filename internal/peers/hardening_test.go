package peers

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestNormalizePeerURLGivesTheCanonicalForm(t *testing.T) {
	valid := map[string]string{
		"http://10.0.0.1:8080":       "http://10.0.0.1:8080",
		"  http://10.0.0.1:8080/ ":   "http://10.0.0.1:8080",
		"HTTP://Replica-A.Example":   "http://replica-a.example",
		"http://Replica-A:8080":      "http://replica-a:8080",
		"http://replica-a:80":        "http://replica-a",
		"http://replica-a:0080":      "http://replica-a",
		"http://[0:0:0:0:0:0:0:1]":   "http://[::1]",
		"http://[FD00::A]:8080":      "http://[fd00::a]:8080",
		"http://[::ffff:10.0.0.1]:1": "http://10.0.0.1:1",
		"http://replica-a:":          "http://replica-a",
	}
	for raw, want := range valid {
		got, err := normalizePeerURL(raw)
		if err != nil || got != want {
			t.Errorf("normalizePeerURL(%q) = %q, %v, want %q", raw, got, err, want)
		}
	}
	invalid := []string{
		"https://10.0.0.1:8080", "ftp://10.0.0.1", "10.0.0.1:8080", "http://", "http://:8080",
		"http://10.0.0.1:0", "http://10.0.0.1:65536", "http://10.0.0.1:99999",
		"http://[fe80::1%25eth0]:8080", "http://10.0.0.1:8080/path", "http://10.0.0.1?x=1",
		"http://10.0.0.1#f", "http://user:pw@10.0.0.1:8080",
	}
	for _, raw := range invalid {
		if got, err := normalizePeerURL(raw); err == nil {
			t.Errorf("normalizePeerURL(%q) = %q, want an error", raw, got)
		}
	}
	if _, err := normalizePeerURL("https://10.0.0.1:8080"); err == nil || !strings.Contains(err.Error(), "TLS") {
		t.Errorf("the https error = %v, want a text about TLS", err)
	}
}

func TestSelfAndListEntriesNamingTheSamePeerCompareEqual(t *testing.T) {
	c, err := New(Config{Peers: "http://Replica-A:80,http://replica-b:8080", Self: "HTTP://REPLICA-A:80/"})
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	if c.Self() != "http://replica-a" {
		t.Fatalf("Self() = %q", c.Self())
	}
	if _, err := New(Config{Peers: "http://replica-a:8080", Self: "http://replica-a:80"}); err == nil {
		t.Fatal("a self URL with another port must not match the list")
	}
}

func TestTheDNSSourceBuildsTheCanonicalURL(t *testing.T) {
	for host, want := range map[string]string{"10.0.0.1": "http://10.0.0.1", "fd00::1": "http://[fd00::1]"} {
		if got := peerURL(host, "80"); got != want {
			t.Errorf("peerURL(%q, 80) = %q, want %q", host, got, want)
		}
	}
	if got := peerURL("fd00::1", "8080"); got != "http://[fd00::1]:8080" {
		t.Errorf("peerURL IPv6 = %q", got)
	}
	self, err := normalizePeerURL("http://10.0.0.1:80")
	if err != nil || self != peerURL("10.0.0.1", "80") {
		t.Errorf("self %q and the DNS form %q differ (%v)", self, peerURL("10.0.0.1", "80"), err)
	}
}

func TestThePeerTransportUsesNoProxy(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://proxy.invalid:3128")
	t.Setenv("http_proxy", "http://proxy.invalid:3128")
	if newTransport().Proxy != nil {
		t.Fatal("the peer transport keeps a proxy function")
	}
	c, err := New(Config{Peers: probeA + "," + probeB, Self: probeA})
	if err != nil {
		t.Fatal(err)
	}
	if c.transport.(*http.Transport).Proxy != nil {
		t.Fatal("the transport of the cluster keeps a proxy function")
	}
	if c.health.client.Transport.(*http.Transport).Proxy != nil {
		t.Fatal("the transport of the probe keeps a proxy function")
	}
}

func TestAnEmptyPeersFileIsAStartError(t *testing.T) {
	for _, content := range []string{"", "\n\n", "# only a comment\n  \n"} {
		path := filepath.Join(t.TempDir(), "peers")
		writePeersFile(t, path, content)
		if _, err := New(Config{PeersFile: path, Self: probeA}); err == nil {
			t.Errorf("New() accepts the peers file %q", content)
		}
		if _, err := ReadListFile(path); err == nil {
			t.Errorf("ReadListFile() accepts the peers file %q", content)
		}
	}
}

func TestAPeersFileWithNoEntryKeepsTheLastGoodList(t *testing.T) {
	logs := captureLogs(t)
	rt := &probeTransport{}
	rt.set(probeB, status(200))
	d, path := fileDriver(t, probeA+"\n"+probeB+"\n", rt)
	d.start()
	d.wantPeers(probeA, probeB)

	writePeersFile(t, path, "")
	d.poll()
	d.poll()
	d.wantPeers(probeA, probeB)
	if got := logs.count("no peer entry"); got != 1 {
		t.Fatalf("log lines for the standing empty file = %d, want 1", got)
	}
	if owner := d.c.Owner("any-file"); owner == "" {
		t.Fatal("the empty file removed the owners")
	}
}

func TestAReplicaThatTheListDoesNotHoldOwnsNoFileWhenEveryPeerIsDown(t *testing.T) {
	rt := &probeTransport{}
	rt.set(probeB, status(200))
	d, _ := fileDriver(t, probeB+"\n", rt)
	if got := d.c.Owner("any-file"); got != "" || d.c.IsSelf("any-file") {
		t.Fatalf("before the first poll Owner = %q, IsSelf = %v, want no owner", got, d.c.IsSelf("any-file"))
	}
	d.start()
	rt.set(probeB, refuse)
	d.poll()
	d.poll()
	d.wantPeers()
	if got := d.c.Owner("any-file"); got != "" || d.c.IsSelf("any-file") {
		t.Fatalf("with no live peer Owner = %q, IsSelf = %v, want no owner", got, d.c.IsSelf("any-file"))
	}

	reached := false
	h := d.c.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/file?room=any-file", nil))
	if reached || rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("the request reached the handler = %v, status = %d, want 503 with no local serve", reached, rec.Code)
	}
}

func TestAListedReplicaThatIsAloneOwnsEveryFileAndADNSEmptySetStillMeansSelf(t *testing.T) {
	rt := &probeTransport{}
	d, _ := fileDriver(t, probeA+"\n"+probeB+"\n", rt)
	d.start()
	d.wantPeers(probeA)
	if got := d.c.Owner("any-file"); got != probeA {
		t.Fatalf("Owner = %q, want self", got)
	}

	dns := newTestDNSCluster(&fakeResolver{}, newFakeTicker())
	if got := dns.Owner("any-file"); got != dns.self || !dns.IsSelf("any-file") {
		t.Fatalf("the DNS source with an empty snapshot gives owner %q, want self", got)
	}
}

func TestAPeersFileThatGroupOrOthersCanWriteGivesAWarning(t *testing.T) {
	logs := captureLogs(t)
	rt := &probeTransport{}
	_, path := fileDriver(t, probeA+"\n", rt)
	if err := os.Chmod(path, 0o666); err != nil {
		t.Fatal(err)
	}
	c, err := New(Config{PeersFile: path, Self: probeA}, WithTransport(rt))
	if err != nil {
		t.Fatal(err)
	}
	if got := logs.count("can write the peers file"); got != 1 {
		t.Fatalf("warnings at the start = %d, want 1", got)
	}
	c.list.read()
	c.list.read()
	if got := logs.count("can write the peers file"); got != 1 {
		t.Fatalf("warnings for a standing state = %d, want 1", got)
	}
	for _, mode := range []os.FileMode{0o600, 0o640, 0o644} {
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
		c.list.read()
	}
	if got := logs.count("can write the peers file"); got != 1 {
		t.Fatalf("warnings for a safe mode = %d, want 1", got)
	}
	if err := os.Chmod(path, 0o620); err != nil {
		t.Fatal(err)
	}
	c.list.read()
	if got := logs.count("can write the peers file"); got != 2 {
		t.Fatalf("warnings after the state started again = %d, want 2", got)
	}
}

func TestAPeersFileThroughASymbolicLinkIsAcceptedAndCheckedAtTheTarget(t *testing.T) {
	logs := captureLogs(t)
	dir := t.TempDir()
	target := filepath.Join(dir, "real")
	writePeersFile(t, target, probeA+"\n")
	link := filepath.Join(dir, "peers")
	if err := os.Symlink(target, link); err != nil {
		t.Skip("no symbolic link:", err)
	}
	if _, err := New(Config{PeersFile: link, Self: probeA}); err != nil {
		t.Fatalf("New() refuses a symbolic link: %v", err)
	}
	if got := logs.count("can write the peers file"); got != 0 {
		t.Fatalf("warnings for a link to a private file = %d, want 0", got)
	}
}

func TestCloseDuringAHangingProbeReturnsAtOnceAndPublishesNothing(t *testing.T) {
	rt := &probeTransport{}
	started := make(chan struct{}, 4)
	rt.set(probeB, func(req *http.Request) (*http.Response, error) {
		started <- struct{}{}
		return hang(req)
	})
	rt.set(probeC, status(200))
	d := staticDriver(t, rt, WithProbeTimeout(time.Hour))
	changed := make(chan struct{}, 1)
	d.c.OnChange(func(_, _ []string) { changed <- struct{}{} })
	d.c.Start()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("the probe did not start")
	}
	done := make(chan struct{})
	go func() { d.c.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Close waits for the hanging probe")
	}
	select {
	case <-changed:
		t.Fatal("the cancelled poll published a set")
	default:
	}
	d.wantPeers()
}

func TestASlowGoodAnswerBeforeTheTimeoutCountsAsGood(t *testing.T) {
	rt := &probeTransport{}
	rt.set(probeB, func(req *http.Request) (*http.Response, error) {
		select {
		case <-time.After(300 * time.Millisecond):
		case <-req.Context().Done():
			return nil, req.Context().Err()
		}
		return status(200)(req)
	})
	d := staticDriver(t, rt, WithProbeTimeout(2*time.Second))
	d.start()
	d.wantPeers(probeA, probeB)
}

// An asymmetric partition: A cannot reach B and C reaches both.
func TestAnAsymmetricPartitionGivesDifferentSetsAndOwners(t *testing.T) {
	list := probeA + "," + probeB + "," + probeC
	build := func(self string, down ...string) *driver {
		rt := &probeTransport{}
		for _, u := range []string{probeA, probeB, probeC} {
			rt.set(u, status(200))
		}
		for _, u := range down {
			rt.set(u, refuse)
		}
		d := newDriver(t, Config{Peers: list, Self: self}, rt)
		d.start()
		return d
	}
	a, b, c := build(probeA, probeB), build(probeB), build(probeC)
	a.wantPeers(probeA, probeC)
	b.wantPeers(probeA, probeB, probeC)
	c.wantPeers(probeA, probeB, probeC)

	var file string
	for i := range 1000 {
		id := fmt.Sprintf("file-%d", i)
		if c.c.Owner(id) == probeB {
			file = id
			break
		}
	}
	if file == "" {
		t.Fatal("no file maps to B")
	}
	if got := c.c.Owner(file); got != probeB || c.c.IsSelf(file) {
		t.Fatalf("on C the owner = %q, want B", got)
	}
	want := rendezvousOwner(file, []string{probeA, probeC})
	if got := a.c.Owner(file); got != want || got == probeB {
		t.Fatalf("on A the owner = %q, want %q (B is out of the set of A)", got, want)
	}
	if got := b.c.Owner(file); got != probeB || !b.c.IsSelf(file) {
		t.Fatalf("on B the owner = %q, want B", got)
	}
}
