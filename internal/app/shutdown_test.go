package app_test

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/app"
	"github.com/zeylos/blocknote-wopi/internal/proof"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/wopitest"
)

// asyncHostTransport sends each request to the host handler in a goroutine, and it stops waiting when the
// context of the request ends, as a network call does.
type asyncHostTransport struct {
	h http.Handler
	// putStarted, when set, gets one signal for each PutFile request.
	putStarted chan struct{}
}

func (tr asyncHostTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if tr.putStarted != nil && req.Method == http.MethodPost && req.Header.Get("X-WOPI-Override") == "PUT" {
		select {
		case tr.putStarted <- struct{}{}:
		default:
		}
	}
	done := make(chan *http.Response, 1)
	go func() {
		rec := httptest.NewRecorder()
		tr.h.ServeHTTP(rec, req)
		done <- rec.Result()
	}()
	select {
	case resp := <-done:
		return resp, nil
	case <-req.Context().Done():
		return nil, req.Context().Err()
	}
}

// shutdownStack is a service on a real unix socket, with a wopitest host that holds one file.
type shutdownStack struct {
	t       *testing.T
	svc     *app.Service
	host    *wopitest.Host
	client  *http.Client
	session string
	conn    *relaytest.Conn
	epoch   string
	// putStarted gets a signal when a PutFile request reaches the host.
	putStarted chan struct{}
}

func newShutdownStack(t *testing.T, timeout time.Duration) *shutdownStack {
	t.Helper()
	const wopiOrigin = "http://wopi.test"
	host := wopitest.New("/wopi/files", time.Hour)
	host.AddUser(wopitest.User{ID: "alice", Name: "Alice", CanWrite: true})
	host.AddFile("f-local", "f-local.md", "alice", []byte("# host\n"))
	host.AddFile("f-docs", "f-docs.docs", "alice", nil)
	putStarted := make(chan struct{}, 1)
	app.SetWOPIHTTPClient(t, &http.Client{
		Transport:     asyncHostTransport{h: host.Handler(), putStarted: putStarted},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	})

	cfg := testConfig(t)
	cfg.AllowedWOPIOrigins = []string{wopiOrigin}
	cfg.ShutdownTimeout = timeout
	cfg.Extensions = []string{"md", "docs"}
	proofKeys, err := proof.Load(cfg)
	if err != nil {
		t.Fatalf("proof.Load() error = %v", err)
	}
	staticFS := fstest.MapFS{
		"index.html": {Data: []byte(`<script type="application/json" id="mw-config">{}</script>`)},
	}
	svc, err := app.NewService(cfg, staticFS, proofKeys)
	if err != nil {
		t.Fatalf("NewService() error = %v", err)
	}

	dir, err := os.MkdirTemp("", "sd")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := dir + "/s"
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = svc.Server.Serve(ln) }()
	t.Cleanup(func() { _ = svc.Server.Close() })

	s := &shutdownStack{t: t, svc: svc, host: host, putStarted: putStarted}
	s.client = &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		},
	}}
	token := host.MintToken("alice", "f-local")
	s.session, _ = realLaunchTTL(t, svc.Server.Handler, token, wopiOrigin+"/wopi/files/f-local", time.Hour)
	return s
}

func (s *shutdownStack) request(method, path, body string) (int, string) {
	s.t.Helper()
	req, err := http.NewRequest(method, "http://relay"+path, strings.NewReader(body))
	if err != nil {
		s.t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+s.session)
	resp, err := s.client.Do(req)
	if err != nil {
		s.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	var sb strings.Builder
	buf := make([]byte, 4096)
	for {
		n, err := resp.Body.Read(buf)
		sb.Write(buf[:n])
		if err != nil {
			break
		}
	}
	return resp.StatusCode, sb.String()
}

// seedAndEdit joins the relay, runs the seed with the host bytes, and makes one edit.
func (s *shutdownStack) seedAndEdit() {
	s.t.Helper()
	c := relaytest.Dial(s.t, s.client, "ws://relay/ws?room=f-local", "alice")
	c.Join(s.session)
	w := relaytest.Expect[relaytest.Welcome](c)
	relaytest.Expect[relaytest.SeedRequest](c)
	_, body := s.request(http.MethodGet, "/api/file", "")
	c.Update([]byte(body))
	c.Seeded()
	for synced, syncer := false, false; !synced || !syncer; {
		switch f := c.Next().(type) {
		case relaytest.Synced:
			synced = true
		case relaytest.Role:
			syncer = syncer || f.Syncer
		}
	}
	edit(s.t, c)
	s.conn, s.epoch = c, w.Epoch
}

func (s *shutdownStack) push(body string) {
	s.t.Helper()
	if code, _ := s.request(http.MethodPut, "/api/file?pos=0&n=1&epoch="+s.epoch, body); code != http.StatusNoContent {
		s.t.Fatalf("PUT /api/file: status %d, want 204", code)
	}
}

func TestShutdownEndsAfterTheHostHasTheBytes(t *testing.T) {
	s := newShutdownStack(t, 5*time.Second)
	s.seedAndEdit()
	s.host.Delay(wopitest.OpPutFile, 300*time.Millisecond)
	s.push("# edited\n")

	if err := s.svc.Shutdown(t.Context()); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}

	if got, _ := s.host.Content("f-local"); string(got) != "# edited\n" {
		t.Fatalf("the host file holds %q when Shutdown returns, want the edited bytes", got)
	}
}

func TestShutdownStopsNewRequestsThenClosesTheSocketsWith4410(t *testing.T) {
	s := newShutdownStack(t, 5*time.Second)
	s.seedAndEdit()
	s.push("# edited\n")

	if err := s.svc.Shutdown(t.Context()); err != nil {
		t.Fatalf("Shutdown() error = %v", err)
	}

	if _, err := s.client.Get("http://relay/healthz"); err == nil {
		t.Fatal("a request after Shutdown worked, want a refused connection")
	}
	s.conn.WantClose(4410)
}

func TestShutdownFlushStopsAtTheTimeout(t *testing.T) {
	s := newShutdownStack(t, 200*time.Millisecond)
	s.seedAndEdit()
	s.host.Delay(wopitest.OpPutFile, 1500*time.Millisecond)
	s.push("# edited\n")

	start := time.Now()
	err := s.svc.Shutdown(t.Context())

	if err == nil {
		t.Fatal("Shutdown() error = nil, want the flush that did not end")
	}
	if took := time.Since(start); took > time.Second {
		t.Fatalf("Shutdown took %v, want it to stop near the timeout of 200 ms", took)
	}
}

func TestShutdownEndsALargeUploadAtOnce(t *testing.T) {
	s := newShutdownStack(t, 5*time.Second)
	token := s.host.MintToken("alice", "f-docs")
	docsSession, _ := realLaunchTTL(t, s.svc.Server.Handler, token, "http://wopi.test/wopi/files/f-docs", time.Hour)

	const length = 12 << 20
	pr, pw := io.Pipe()
	t.Cleanup(func() { _ = pw.Close() })
	req, err := http.NewRequest(http.MethodPost, "http://relay/api/assets?room=f-docs&kind=media", pr)
	if err != nil {
		t.Fatal(err)
	}
	req.ContentLength = length
	req.Header.Set("Authorization", "Bearer "+docsSession)
	answer := make(chan int, 1)
	go func() {
		resp, err := s.client.Do(req)
		if err != nil {
			answer <- 0
			return
		}
		_ = resp.Body.Close()
		answer <- resp.StatusCode
	}()
	_, _ = pw.Write([]byte("\x00\x00\x00\x18ftypisom\x00\x00\x00\x00"))
	time.Sleep(200 * time.Millisecond)

	done := make(chan error, 1)
	go func() { done <- s.svc.Shutdown(t.Context()) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Shutdown() error = %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Shutdown waited for the upload in progress")
	}
	if status := <-answer; status != http.StatusServiceUnavailable {
		t.Fatalf("upload status = %d, want 503", status)
	}
}
