package fileapi_test

import (
	"context"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

// A replica that forwards an upload to the owner reads the body in the peers middleware, before the handler runs.
// The deadline of the upload must already be long there.
func TestUploadDeadlineAppliesBeforeTheForwardingMiddleware(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	forward := func(http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, err := io.Copy(io.Discard, r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusRequestTimeout)
				return
			}
			w.WriteHeader(http.StatusAccepted)
		})
	}
	mux := http.NewServeMux()
	fileapi.New(f.sessions, f.getFile, f.store, 1<<20, fileapi.WithDocs(mediaCodec(), f.stores)).RegisterRoutes(mux, forward)

	dir, err := os.MkdirTemp("", "fw")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: mux, ReadTimeout: 150 * time.Millisecond}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", sock)
	}}}

	for _, tc := range []struct {
		name   string
		length int64
	}{
		{"chunked body", -1},
		{"length above the image limit", 2000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pr, pw := io.Pipe()
			half := make([]byte, 1000)
			go func() {
				_, _ = pw.Write(half)
				time.Sleep(400 * time.Millisecond)
				_, _ = pw.Write(half)
				_ = pw.Close()
			}()
			req, _ := http.NewRequest(http.MethodPost, "http://unix/api/assets?room=doc-1&kind=media", pr)
			if tc.length > 0 {
				req.ContentLength = tc.length
			}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("slow upload: %v", err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusAccepted {
				t.Fatalf("status = %d, want 202: the forwarding middleware read the body with the server deadline", resp.StatusCode)
			}
		})
	}
}
