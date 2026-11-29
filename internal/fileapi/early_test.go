package fileapi_test

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

// rawUpload is a client that sends the headers of an upload and then the body in steps, and reads the answer on its own.
type rawUpload struct {
	conn   net.Conn
	answer chan *http.Response
}

func (f *docsFixture) rawUpload(srv *liveServer, bearer, query string, length int) *rawUpload {
	f.t.Helper()
	conn, err := srv.dial()
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() { _ = conn.Close() })
	_, err = fmt.Fprintf(conn, "POST /api/assets%s HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer %s\r\nContent-Length: %d\r\n\r\n", query, bearer, length)
	if err != nil {
		f.t.Fatal(err)
	}
	u := &rawUpload{conn: conn, answer: make(chan *http.Response, 1)}
	go func() {
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			u.answer <- nil
			return
		}
		u.answer <- resp
	}()
	return u
}

func (u *rawUpload) send(n int, limit time.Duration) error {
	_ = u.conn.SetWriteDeadline(time.Now().Add(limit))
	_, err := u.conn.Write(make([]byte, n))
	return err
}

func (u *rawUpload) wait(t *testing.T, d time.Duration) *http.Response {
	t.Helper()
	select {
	case resp := <-u.answer:
		if resp == nil {
			t.Fatal("the connection ended before an answer")
		}
		t.Cleanup(func() { _ = resp.Body.Close() })
		return resp
	case <-time.After(d):
		t.Fatal("no answer in time")
		return nil
	}
}

func (u *rawUpload) noAnswerYet(t *testing.T, d time.Duration) {
	t.Helper()
	select {
	case <-u.answer:
		t.Fatal("the server answered before the end of the wait")
	case <-time.After(d):
	}
}

func (f *docsFixture) holdLargeSlot(srv *liveServer, bearer string) *liveUpload {
	up := f.largeUpload(srv, bearer, "?kind=media", 5000)
	_, _ = up.body.Write(mp4Data(100))
	time.Sleep(150 * time.Millisecond)
	return up
}

func TestLargeUploadWaitsForTheSlotOfItsRoom(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	srv := f.serve()
	first := f.holdLargeSlot(srv, f.writer)
	second := f.largeUpload(srv, f.writer, "?kind=media", 5000)
	go func() { _, _ = second.body.Write(mp4Data(5000 - 16)) }()
	select {
	case <-second.done:
		t.Fatal("the second large upload of a room did not wait")
	case <-time.After(400 * time.Millisecond):
	}
	go func() {
		_, _ = first.body.Write(mp4Data(5000 - 116 - 16))
		_ = first.body.Close()
	}()
	first.wait(t, 3*time.Second)
	if resp := second.wait(t, 3*time.Second); resp.StatusCode != http.StatusCreated {
		t.Fatalf("second large upload after the wait = %d, want 201", resp.StatusCode)
	}
	other := f.largeUpload(srv, f.tokenOfRoom(1), "?kind=media", 5000)
	_, _ = other.body.Write(mp4Data(10))
	wantCode(t, f.post(f.writer, "?kind=media", mp4Data(100)), http.StatusCreated, "")
}

func TestLargeUploadGets429AfterTheWaitLimit(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec(), fileapi.WithLargeSlotWait(400*time.Millisecond))
	srv := f.serve()
	f.holdLargeSlot(srv, f.writer)
	started := time.Now()
	second := f.rawUpload(srv, f.writer, "?kind=media", 5000)
	resp := second.wait(t, 3*time.Second)
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429", resp.StatusCode)
	}
	if waited := time.Since(started); waited < 350*time.Millisecond {
		t.Errorf("the answer came after %v, before the wait limit", waited)
	}
	if resp.ContentLength <= 0 {
		t.Errorf("the early answer has no Content-Length: %d", resp.ContentLength)
	}
}

func TestLargeUploadWaitHasACap(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec(), fileapi.WithLargeSlotWait(5*time.Second), fileapi.WithLargeWaiterCaps(1, 16))
	srv := f.serve()
	f.holdLargeSlot(srv, f.writer)
	waiting := f.rawUpload(srv, f.writer, "?kind=media", 5000)
	time.Sleep(150 * time.Millisecond)
	beyond := f.rawUpload(srv, f.writer, "?kind=media", 5000)
	if resp := beyond.wait(t, time.Second); resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("upload beyond the cap of waiters = %d, want 429 at once", resp.StatusCode)
	}
	waiting.noAnswerYet(t, 100*time.Millisecond)
}

func TestWaitingUploadReadsNoBody(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	srv := f.serve()
	first := f.holdLargeSlot(srv, f.writer)
	waiting := f.rawUpload(srv, f.writer, "?kind=media", 4<<20)
	if err := waiting.send(4<<20, 700*time.Millisecond); err == nil {
		t.Fatal("the server read 4 MiB of a body while the upload waited for a slot")
	}
	_ = first.body.Close()
}

func TestCancelUploadsEndsAWait(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	srv := f.serve()
	f.holdLargeSlot(srv, f.writer)
	waiting := f.rawUpload(srv, f.writer, "?kind=media", 5000)
	time.Sleep(150 * time.Millisecond)
	f.handler.CancelUploads()
	if resp := waiting.wait(t, 3*time.Second); resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("waiting upload at shutdown = %d, want 503", resp.StatusCode)
	}
}

// The body is above 256 KiB, so net/http closes the connection under it when the handler returns with the body unread.
func TestEarlyAnswerReadsTheBodyToItsEnd(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec(), fileapi.WithLargeSlotWait(50*time.Millisecond))
	srv := f.serve()
	f.holdLargeSlot(srv, f.writer)
	second := f.rawUpload(srv, f.writer, "?kind=media", 3<<20)
	if resp := second.wait(t, 3*time.Second); resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429", resp.StatusCode)
	}
	if err := second.send(3<<20, 3*time.Second); err != nil {
		t.Fatalf("the server did not read the body after the early answer: %v", err)
	}
}

func TestEarlyAnswerOf413ReadsABodyUpToTheBound(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	srv := f.serve()
	up := f.rawUpload(srv, f.writer, "?kind=media", 4<<20+1000)
	if resp := up.wait(t, 3*time.Second); resp.StatusCode != http.StatusRequestEntityTooLarge || resp.ContentLength <= 0 {
		t.Fatalf("status = %d, length = %d, want 413 with a length", resp.StatusCode, resp.ContentLength)
	}
	if err := up.send(4<<20+1000, 3*time.Second); err != nil {
		t.Fatalf("the server did not read the body of the 413: %v", err)
	}
}

func TestEarlyAnswerOf413ClosesTheConnectionAboveTheBound(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	srv := f.serve()
	up := f.rawUpload(srv, f.writer, "?kind=media", 1<<30)
	resp := up.wait(t, 3*time.Second)
	if resp.StatusCode != http.StatusRequestEntityTooLarge || !resp.Close {
		t.Fatalf("status = %d, close = %v, want 413 and a closed connection", resp.StatusCode, resp.Close)
	}
	_ = up.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := io.Copy(io.Discard, up.conn); err != nil {
		t.Fatalf("the connection stays open: %v", err)
	}
}

func TestEarlyAnswersHaveACapOfDrains(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec(), fileapi.WithDrainCaps(1, 2))
	srv := f.serve()
	first := f.rawUpload(srv, f.writer, "?kind=media&room=doc-1", 4<<20+1000)
	if resp := first.wait(t, 3*time.Second); resp.Close {
		t.Fatal("the first drain was refused")
	}
	other := f.rawUpload(srv, f.tokenOfRoom(1), "?kind=media&room=room-1", 4<<20+1000)
	if resp := other.wait(t, 3*time.Second); resp.Close {
		t.Fatal("a drain of another room was refused")
	}
	again := f.rawUpload(srv, f.writer, "?kind=media&room=doc-1", 4<<20+1000)
	if resp := again.wait(t, 3*time.Second); !resp.Close {
		t.Fatal("a second drain of one room did not close the connection")
	}
	third := f.rawUpload(srv, f.tokenOfRoom(2), "?kind=media&room=room-2", 4<<20+1000)
	if resp := third.wait(t, 3*time.Second); !resp.Close {
		t.Fatal("a drain above the cap of the process did not close the connection")
	}
}

func TestCancelUploadsEndsADrain(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	srv := f.serve()
	up := f.rawUpload(srv, f.writer, "?kind=media", 4<<20+1000)
	up.wait(t, 3*time.Second)
	_ = up.send(1000, time.Second)
	f.handler.CancelUploads()
	_ = up.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := io.Copy(io.Discard, up.conn); err != nil {
		t.Fatalf("the drain stays after CancelUploads: %v", err)
	}
}

func TestShutdownAnswerReachesAnUploadInProgress(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	srv := f.serve()
	up := f.rawUpload(srv, f.writer, "?kind=media", 3<<20)
	if err := up.send(100<<10, time.Second); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	f.handler.CancelUploads()
	if resp := up.wait(t, 3*time.Second); resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", resp.StatusCode)
	}
	if err := up.send(3<<20-100<<10, 3*time.Second); err != nil {
		t.Fatalf("the server closed the connection under the body of the 503: %v", err)
	}
}

func TestShutdownAnswerBeforeTheReadReachesTheSender(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	srv := f.serve()
	f.handler.CancelUploads()
	up := f.rawUpload(srv, f.writer, "?kind=media", 3<<20)
	if resp := up.wait(t, 3*time.Second); resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", resp.StatusCode)
	}
	if err := up.send(3<<20, 3*time.Second); err != nil {
		t.Fatalf("the server closed the connection under the body of the 503: %v", err)
	}
}

// A replica that forwards an upload must also read the rest of the body after the answer of the owner.
func TestEarlyAnswerThroughAReplicaReadsTheBodyToItsEnd(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec(), fileapi.WithLargeSlotWait(50*time.Millisecond))
	owner := f.serve()
	f.holdLargeSlot(owner, f.writer)
	proxy := &httputil.ReverseProxy{
		Transport:     owner.client.Transport,
		FlushInterval: -1,
		Rewrite:       func(pr *httputil.ProxyRequest) { pr.Out.URL.Scheme, pr.Out.URL.Host = "http", "unix" },
	}
	mux := http.NewServeMux()
	fileapi.New(f.sessions, f.getFile, f.store, 1<<20, fileapi.WithDocs(mediaCodec(), f.stores)).RegisterRoutes(mux, func(http.Handler) http.Handler { return proxy })
	dir, err := os.MkdirTemp("", "rep")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	replica := &liveServer{dial: func() (net.Conn, error) { var d net.Dialer; return d.DialContext(context.Background(), "unix", sock) }}

	up := f.rawUpload(replica, f.writer, "?kind=media&room=doc-1", 3<<20)
	if resp := up.wait(t, 3*time.Second); resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429", resp.StatusCode)
	}
	for sent := 0; sent < 3<<20; sent += 64 << 10 {
		if err := up.send(64<<10, 3*time.Second); err != nil {
			t.Fatalf("the replica closed under the body after %d bytes: %v", sent, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestRefusedSessionStillReadsTheBodyToItsEnd(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	srv := f.serve()
	up := f.rawUpload(srv, "not-a-token", "?kind=media", 3<<20)
	if resp := up.wait(t, 3*time.Second); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", resp.StatusCode)
	}
	if err := up.send(3<<20, 3*time.Second); err != nil {
		t.Fatalf("the server did not read the body of the 401: %v", err)
	}
}

func TestAnswersOfUnverifiedRequestsCannotTakeEveryDrain(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec(), fileapi.WithDrainCaps(16, 16))
	srv := f.serve()
	for i := 0; i < 16; i++ {
		up := f.rawUpload(srv, "not-a-token", fmt.Sprintf("?kind=media&room=x%d", i), 4<<20)
		up.wait(t, 3*time.Second)
	}
	honest := f.rawUpload(srv, f.writer, "?kind=media&room=doc-1", 4<<20+1000)
	if resp := honest.wait(t, 3*time.Second); resp.Close {
		t.Fatal("unverified requests took the drains of a verified request")
	}
}

func TestUnverifiedRequestsHaveACapOfTwoDrains(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec(), fileapi.WithDrainCaps(16, 16))
	srv := f.serve()
	for i := 0; i < 2; i++ {
		up := f.rawUpload(srv, "not-a-token", "?kind=media", 4<<20+1000)
		if resp := up.wait(t, 3*time.Second); resp.Close {
			t.Fatalf("unverified drain %d was refused", i+1)
		}
	}
	third := f.rawUpload(srv, "not-a-token", "?kind=media", 4<<20+1000)
	if resp := third.wait(t, 3*time.Second); !resp.Close {
		t.Fatal("a third unverified drain did not close the connection")
	}
}

func TestDrainCapOfARoomUsesTheRoomOfTheToken(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec(), fileapi.WithDrainCaps(1, 16))
	srv := f.serve()
	first := f.rawUpload(srv, f.writer, "?kind=media&room=a", 4<<20+1000)
	if resp := first.wait(t, 3*time.Second); resp.Close {
		t.Fatal("the first drain was refused")
	}
	again := f.rawUpload(srv, f.writer, "?kind=media&room=b", 4<<20+1000)
	if resp := again.wait(t, 3*time.Second); !resp.Close {
		t.Fatal("a new room parameter passed the cap of the room of the token")
	}
}

func TestDrainWithNoBytesGivesItsSlotBack(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec(), fileapi.WithDrainCaps(1, 1), fileapi.WithDrainIdle(300*time.Millisecond))
	srv := f.serve()
	idle := f.rawUpload(srv, f.writer, "?kind=media", 4<<20+1000)
	idle.wait(t, 3*time.Second)
	time.Sleep(800 * time.Millisecond)
	next := f.rawUpload(srv, f.writer, "?kind=media", 4<<20+1000)
	if resp := next.wait(t, 3*time.Second); resp.Close {
		t.Fatal("a drain with no bytes kept its slot")
	}
}
