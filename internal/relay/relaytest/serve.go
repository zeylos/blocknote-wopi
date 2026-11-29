package relaytest

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"sync"
	"testing"
)

// Server serves a handler on a unix socket. Loopback TCP is not reliable in
// some sandboxes, and a unix socket supports the WebSocket upgrade.
type Server struct {
	// Sock is the path of the unix socket.
	Sock string
	// Client dials the socket for each request, whatever the URL host is.
	Client *http.Client
}

// Serve starts h on a new unix socket. The test cleanup stops the server.
func Serve(t testing.TB, h http.Handler) *Server {
	t.Helper()
	dir, err := os.MkdirTemp("", "rt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := dir + "/s"
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { srv.Close() })
	return &Server{Sock: sock, Client: &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		},
	}}}
}

// Router is an http.RoundTripper that sends each request to the unix socket
// registered for the host:port of the request URL. It counts the requests
// for each host.
type Router struct {
	mu    sync.Mutex
	socks map[string]string
	hits  map[string]int
	trans *http.Transport
}

// NewRouter returns a Router with no route.
func NewRouter() *Router {
	r := &Router{socks: map[string]string{}, hits: map[string]int{}}
	r.trans = &http.Transport{
		DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) {
			r.mu.Lock()
			sock, ok := r.socks[addr]
			r.mu.Unlock()
			if !ok {
				return nil, fmt.Errorf("relaytest: no route for %q", addr)
			}
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		},
	}
	return r
}

// Add routes hostPort to the server.
func (r *Router) Add(hostPort string, s *Server) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.socks[hostPort] = s.Sock
}

// Hits returns the number of requests that went to hostPort.
func (r *Router) Hits(hostPort string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.hits[hostPort]
}

// RoundTrip implements http.RoundTripper.
func (r *Router) RoundTrip(req *http.Request) (*http.Response, error) {
	r.mu.Lock()
	r.hits[req.URL.Host]++
	r.mu.Unlock()
	return r.trans.RoundTrip(req)
}
