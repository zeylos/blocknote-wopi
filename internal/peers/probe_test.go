package peers

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	probeA = "http://10.0.0.1:8080"
	probeB = "http://10.0.0.2:8080"
	probeC = "http://10.0.0.3:8080"
)

type probeAnswer func(req *http.Request) (*http.Response, error)

func status(code int) probeAnswer {
	return func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader("x")), Header: http.Header{}}, nil
	}
}

func redirectTo(target string) probeAnswer {
	return func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusFound, Body: http.NoBody, Header: http.Header{"Location": {target}}}, nil
	}
}

func refuse(*http.Request) (*http.Response, error) { return nil, errors.New("connection refused") }

func hang(req *http.Request) (*http.Response, error) {
	<-req.Context().Done()
	return nil, req.Context().Err()
}

// probeTransport answers each request by the host. A host with no answer refuses the connection.
type probeTransport struct {
	mu      sync.Mutex
	answers map[string]probeAnswer
	seen    []string
}

func (pt *probeTransport) set(url string, a probeAnswer) {
	pt.mu.Lock()
	defer pt.mu.Unlock()
	if pt.answers == nil {
		pt.answers = map[string]probeAnswer{}
	}
	pt.answers[strings.TrimPrefix(url, "http://")] = a
}

func (pt *probeTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	pt.mu.Lock()
	pt.seen = append(pt.seen, req.Method+" "+req.URL.Host+req.URL.Path)
	a := pt.answers[req.URL.Host]
	pt.mu.Unlock()
	if a == nil {
		return refuse(req)
	}
	resp, err := a(req)
	if resp != nil {
		resp.Request = req
	}
	return resp, err
}

func (pt *probeTransport) requests() []string {
	pt.mu.Lock()
	defer pt.mu.Unlock()
	return append([]string(nil), pt.seen...)
}

// driver runs the polls of one cluster by hand.
type driver struct {
	t      *testing.T
	c      *Cluster
	ticks  chan time.Time
	polled chan struct{}
}

func newDriver(t *testing.T, cfg Config, rt http.RoundTripper, opts ...Option) *driver {
	t.Helper()
	d := &driver{t: t, ticks: make(chan time.Time), polled: make(chan struct{}, 16)}
	opts = append([]Option{
		WithTransport(rt), WithTicks(d.ticks), WithAfterPoll(func() { d.polled <- struct{}{} }), WithProbeTimeout(time.Second),
	}, opts...)
	c, err := New(cfg, opts...)
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}
	d.c = c
	return d
}

func (d *driver) start() {
	d.t.Helper()
	d.c.Start()
	d.t.Cleanup(d.c.Close)
	d.wait()
}

func (d *driver) poll() {
	d.t.Helper()
	d.ticks <- time.Now()
	d.wait()
}

func (d *driver) wait() {
	d.t.Helper()
	select {
	case <-d.polled:
	case <-time.After(5 * time.Second):
		d.t.Fatal("the poll did not end")
	}
}

func (d *driver) wantPeers(want ...string) {
	d.t.Helper()
	if got := d.c.Peers(); !equalStrings(got, want) {
		d.t.Fatalf("peers = %v, want %v", got, want)
	}
}

func staticDriver(t *testing.T, rt http.RoundTripper, opts ...Option) *driver {
	t.Helper()
	return newDriver(t, Config{Peers: probeA + "," + probeB + "," + probeC, Self: probeA}, rt, opts...)
}

func TestProbeAPeerIsOutUntilItsFirstGoodProbe(t *testing.T) {
	rt := &probeTransport{}
	rt.set(probeC, status(200))
	d := staticDriver(t, rt)
	d.start()
	d.wantPeers(probeA, probeC)

	rt.set(probeB, status(200))
	d.poll()
	d.wantPeers(probeA, probeB, probeC)
}

func TestProbeAPeerLeavesAfterTwoFailedProbesAndReturnsAfterOneGoodProbe(t *testing.T) {
	rt := &probeTransport{}
	rt.set(probeB, status(200))
	rt.set(probeC, status(200))
	d := staticDriver(t, rt)
	d.start()
	d.wantPeers(probeA, probeB, probeC)

	rt.set(probeB, refuse)
	d.poll()
	d.wantPeers(probeA, probeB, probeC)
	d.poll()
	d.wantPeers(probeA, probeC)
	d.poll()
	d.wantPeers(probeA, probeC)

	rt.set(probeB, status(200))
	d.poll()
	d.wantPeers(probeA, probeB, probeC)
}

func TestProbeAGoodProbeBetweenTwoFailuresResetsTheCount(t *testing.T) {
	rt := &probeTransport{}
	rt.set(probeB, status(200))
	d := newDriver(t, Config{Peers: probeA + "," + probeB, Self: probeA}, rt)
	d.start()
	for range 3 {
		rt.set(probeB, refuse)
		d.poll()
		rt.set(probeB, status(200))
		d.poll()
		d.wantPeers(probeA, probeB)
	}
}

func TestProbeCountsANon200AnswerAndARedirectAsFailed(t *testing.T) {
	for name, answer := range map[string]probeAnswer{
		"500":      status(500),
		"503":      status(503),
		"204":      status(204),
		"redirect": redirectTo(probeC + "/healthz"),
	} {
		t.Run(name, func(t *testing.T) {
			rt := &probeTransport{}
			rt.set(probeB, status(200))
			rt.set(probeC, status(200))
			d := newDriver(t, Config{Peers: probeA + "," + probeB, Self: probeA}, rt)
			d.start()
			d.wantPeers(probeA, probeB)

			rt.set(probeB, answer)
			d.poll()
			d.poll()
			d.wantPeers(probeA)
			for _, r := range rt.requests() {
				if strings.Contains(r, "10.0.0.3") {
					t.Fatalf("the probe followed a redirect: %v", rt.requests())
				}
			}
		})
	}
}

func TestProbeSendsGetHealthzToEachPeerExceptSelf(t *testing.T) {
	rt := &probeTransport{}
	d := staticDriver(t, rt)
	d.start()
	got := rt.requests()
	want := map[string]bool{"GET 10.0.0.2:8080/healthz": true, "GET 10.0.0.3:8080/healthz": true}
	if len(got) != len(want) {
		t.Fatalf("requests = %v, want one probe for each of the two other peers", got)
	}
	for _, r := range got {
		if !want[r] {
			t.Fatalf("unexpected request %q in %v", r, got)
		}
	}
}

func TestProbeSelfIsAlwaysIn(t *testing.T) {
	d := staticDriver(t, &probeTransport{})
	d.start()
	for range 3 {
		d.poll()
		d.wantPeers(probeA)
	}
	if !d.c.IsSelf("any-file") {
		t.Fatal("the replica does not own a file while it is the only peer in")
	}
}

func TestProbeAHangingProbeEndsAtTheTimeoutAndCountsAsFailed(t *testing.T) {
	rt := &probeTransport{}
	rt.set(probeB, status(200))
	d := newDriver(t, Config{Peers: probeA + "," + probeB, Self: probeA}, rt, WithProbeTimeout(30*time.Millisecond))
	d.start()
	d.wantPeers(probeA, probeB)

	rt.set(probeB, hang)
	began := time.Now()
	d.poll()
	if elapsed := time.Since(began); elapsed > 3*time.Second {
		t.Fatalf("a poll with a hanging probe took %v", elapsed)
	}
	d.wantPeers(probeA, probeB)
	d.poll()
	d.wantPeers(probeA)
}

func TestProbeRunsTheProbesOfOnePollInParallel(t *testing.T) {
	var mu sync.Mutex
	arrived := 0
	barrier := make(chan struct{})
	both := func(*http.Request) (*http.Response, error) {
		mu.Lock()
		arrived++
		if arrived == 2 {
			close(barrier)
		}
		mu.Unlock()
		select {
		case <-barrier:
			return status(200)(nil)
		case <-time.After(2 * time.Second):
			return nil, errors.New("the other probe never started")
		}
	}
	rt := &probeTransport{}
	rt.set(probeB, both)
	rt.set(probeC, both)
	d := staticDriver(t, rt)
	d.start()
	d.wantPeers(probeA, probeB, probeC)
}

func TestProbeACancelledProbeIsNotAFailedProbe(t *testing.T) {
	rt := &probeTransport{}
	rt.set(probeB, status(200))
	d := newDriver(t, Config{Peers: probeA + "," + probeB, Self: probeA}, rt)
	p := d.c.health
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, ok := p.filter(ctx, []string{probeA, probeB}); ok {
		t.Fatal("filter() returned a set for a cancelled context")
	}
}

func TestProbeNewRefusesBadSourceSettings(t *testing.T) {
	file := filepath.Join(t.TempDir(), "peers")
	writePeersFile(t, file, probeA+"\n")
	tests := map[string]Config{
		"two sources":         {DNS: "svc:8080", Peers: probeA, Self: probeA},
		"static and file":     {Peers: probeA, PeersFile: file, Self: probeA},
		"self not listed":     {Peers: probeB, Self: probeA},
		"invalid item":        {Peers: probeA + ",nope", Self: probeA},
		"empty item":          {Peers: probeA + ",", Self: probeA},
		"duplicate":           {Peers: probeA + "," + probeA + "/", Self: probeA},
		"missing file":        {PeersFile: filepath.Join(t.TempDir(), "none"), Self: probeA},
		"invalid self":        {Peers: probeA, Self: "10.0.0.1"},
		"fake file and peers": {FakeFile: file, Peers: probeA, Self: probeA},
	}
	for name, cfg := range tests {
		t.Run(name, func(t *testing.T) {
			if _, err := New(cfg); err == nil {
				t.Fatal("New() accepted the settings")
			}
		})
	}
}

func TestParseListAcceptsSpacesAndSorts(t *testing.T) {
	got, err := ParseList(" http://10.0.0.2:8080/ , http://10.0.0.1:8080 ")
	if err != nil {
		t.Fatalf("ParseList() error = %v", err)
	}
	if want := []string{probeA, probeB}; !equalStrings(got, want) {
		t.Fatalf("ParseList() = %v, want %v", got, want)
	}
}

func TestTheTestFileSourceSendsNoProbe(t *testing.T) {
	path := filepath.Join(t.TempDir(), "peers")
	writePeersFile(t, path, "10.0.0.1:8080\n10.0.0.2:8080\n")
	rt := &probeTransport{}
	d := newDriver(t, Config{FakeFile: path, Self: probeA}, rt)
	d.start()
	d.poll()
	d.wantPeers(probeA, probeB)
	if got := rt.requests(); len(got) != 0 {
		t.Fatalf("the test file source sent requests: %v", got)
	}
}

func TestTheDNSSourceSendsNoProbe(t *testing.T) {
	resolver := &fakeResolver{}
	rt := &probeTransport{}
	d := newDriver(t, Config{DNS: "svc.local:8080", Self: probeA}, rt, WithResolver(resolver))
	d.start()
	d.poll()
	if got := rt.requests(); len(got) != 0 {
		t.Fatalf("the DNS source sent requests: %v", got)
	}
}

func fileDriver(t *testing.T, content string, rt http.RoundTripper) (*driver, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "peers")
	writePeersFile(t, path, content)
	return newDriver(t, Config{PeersFile: path, Self: probeA}, rt), path
}

func TestFileSourceFollowsTheFile(t *testing.T) {
	rt := &probeTransport{}
	rt.set(probeB, status(200))
	rt.set(probeC, status(200))
	d, path := fileDriver(t, "# peers\n"+probeA+"\n\n"+probeB+"\n", rt)
	d.start()
	d.wantPeers(probeA, probeB)

	writePeersFile(t, path, probeA+"\n"+probeB+"\n"+probeC+"\n")
	d.poll()
	d.wantPeers(probeA, probeB, probeC)

	writePeersFile(t, path, probeA+"\n"+probeC+"\n")
	d.poll()
	d.wantPeers(probeA, probeC)
}

func TestFileSourceKeepsTheLastGoodListOnABadLineOrAReadError(t *testing.T) {
	rt := &probeTransport{}
	rt.set(probeB, status(200))
	d, path := fileDriver(t, probeA+"\n"+probeB+"\n", rt)
	d.start()
	d.wantPeers(probeA, probeB)

	writePeersFile(t, path, probeA+"\nnot a url\n")
	d.poll()
	d.wantPeers(probeA, probeB)

	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	d.poll()
	d.wantPeers(probeA, probeB)

	rt.set(probeB, refuse)
	d.poll()
	d.poll()
	d.wantPeers(probeA)
}

func TestFileSourceDropsTheStateOfAPeerThatTheFileNoLongerLists(t *testing.T) {
	rt := &probeTransport{}
	rt.set(probeB, status(200))
	d, path := fileDriver(t, probeA+"\n"+probeB+"\n", rt)
	d.start()
	d.wantPeers(probeA, probeB)

	writePeersFile(t, path, probeA+"\n")
	d.poll()
	d.wantPeers(probeA)

	rt.set(probeB, refuse)
	writePeersFile(t, path, probeA+"\n"+probeB+"\n")
	d.poll()
	d.wantPeers(probeA)

	rt.set(probeB, status(200))
	d.poll()
	d.wantPeers(probeA, probeB)
}

func TestFileSourceWithoutSelfOwnsNothing(t *testing.T) {
	rt := &probeTransport{}
	rt.set(probeB, status(200))
	d, _ := fileDriver(t, probeB+"\n", rt)
	d.start()
	d.wantPeers(probeB)
	if d.c.IsSelf("any-file") {
		t.Fatal("the replica owns a file although the file does not list it")
	}
}

type logLines struct {
	mu    sync.Mutex
	lines []string
}

func (l *logLines) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, strings.TrimSpace(string(p)))
	return len(p), nil
}

func (l *logLines) count(substr string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, line := range l.lines {
		if strings.Contains(line, substr) {
			n++
		}
	}
	return n
}

func captureLogs(t *testing.T) *logLines {
	t.Helper()
	l := &logLines{}
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(l, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	return l
}

func TestFileSourceLogsAnErrorWhenItStartsOrChanges(t *testing.T) {
	logs := captureLogs(t)
	rt := &probeTransport{}
	d, path := fileDriver(t, probeA+"\n", rt)
	d.start()

	writePeersFile(t, path, probeA+"\nbad one\n")
	d.poll()
	d.poll()
	d.poll()
	if got := logs.count("not usable"); got != 1 {
		t.Fatalf("log lines for one standing error = %d, want 1", got)
	}

	writePeersFile(t, path, probeA+"\n\nbad two\n")
	d.poll()
	d.poll()
	if got := logs.count("not usable"); got != 2 {
		t.Fatalf("log lines after the error changed = %d, want 2", got)
	}

	writePeersFile(t, path, probeA+"\n")
	d.poll()
	writePeersFile(t, path, probeA+"\nbad two\n")
	d.poll()
	if got := logs.count("not usable"); got != 3 {
		t.Fatalf("log lines after a new start of the same error = %d, want 3", got)
	}
}

func TestFileSourceLogsOnceWhenTheFileDoesNotListSelf(t *testing.T) {
	logs := captureLogs(t)
	d, path := fileDriver(t, probeB+"\n", &probeTransport{})
	d.start()
	d.poll()
	d.poll()
	if got := logs.count("does not list this replica"); got != 1 {
		t.Fatalf("log lines for a standing state = %d, want 1", got)
	}
	writePeersFile(t, path, probeA+"\n")
	d.poll()
	writePeersFile(t, path, probeB+"\n")
	d.poll()
	if got := logs.count("does not list this replica"); got != 2 {
		t.Fatalf("log lines after the state started again = %d, want 2", got)
	}
}

func TestProbeDrivenChangesUseTheTwoPollConfirmation(t *testing.T) {
	rt := &probeTransport{}
	d := newDriver(t, Config{Peers: probeA + "," + probeB, Self: probeA}, rt)
	var changes changeLog
	var pending, unchanged int
	d.c.OnChange(changes.add)
	d.c.OnPending(func([]string) { pending++ })
	d.c.OnUnchanged(func([]string) { unchanged++ })
	d.start()
	if got := changes.all(); len(got) != 1 || !equalStrings(got[0].new, []string{probeA}) {
		t.Fatalf("changes after the first poll = %v, want one change to [A]", got)
	}

	rt.set(probeB, status(200))
	d.poll()
	if got := changes.all(); len(got) != 1 || pending != 1 {
		t.Fatalf("after one good probe: changes %v, pending %d; want no change and one pending", got, pending)
	}
	d.poll()
	got := changes.all()
	if len(got) != 2 || !equalStrings(got[1].old, []string{probeA}) || !equalStrings(got[1].new, []string{probeA, probeB}) {
		t.Fatalf("changes after the second poll = %v, want [A] to [A B]", got)
	}

	rt.set(probeB, refuse)
	d.poll()
	d.poll()
	if got := changes.all(); len(got) != 2 {
		t.Fatalf("one poll after the failure made a change: %v", got)
	}
	d.poll()
	if got := changes.all(); len(got) != 3 || !equalStrings(got[2].new, []string{probeA}) {
		t.Fatalf("changes after the failure was confirmed = %v, want a change to [A]", got)
	}

	// One flap: a failed probe that the next probe takes back changes nothing.
	rt.set(probeB, status(200))
	d.poll()
	d.poll()
	d.poll()
	before := unchanged
	rt.set(probeB, refuse)
	d.poll()
	rt.set(probeB, status(200))
	d.poll()
	if len(changes.all()) != 4 {
		t.Fatalf("changes = %d, want 4 (the return of B confirmed, no change for the flap)", len(changes.all()))
	}
	if unchanged == before {
		t.Fatal("OnUnchanged did not run after the flap")
	}
}

func TestProbeBodyIsClosed(t *testing.T) {
	var closed bool
	rt := &probeTransport{}
	rt.set(probeB, func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: &closeSpy{Reader: bytes.NewReader([]byte("ok")), closed: &closed}}, nil
	})
	d := newDriver(t, Config{Peers: probeA + "," + probeB, Self: probeA}, rt)
	d.start()
	if !closed {
		t.Fatal("the probe left the response body open")
	}
}

type closeSpy struct {
	io.Reader
	closed *bool
}

func (c *closeSpy) Close() error { *c.closed = true; return nil }
