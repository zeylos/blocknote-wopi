package fileapi

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
)

func waitForQueue(u *uploadSlots, n int) {
	for {
		u.mu.Lock()
		got := len(u.queue)
		u.mu.Unlock()
		if got == n {
			return
		}
		time.Sleep(time.Millisecond)
	}
}

func TestAbortedForwardGivesTheDrainSlotBack(t *testing.T) {
	dir := t.TempDir()
	owner, err := net.Listen("unix", dir+"/o")
	if err != nil {
		t.Skip(err)
	}
	defer owner.Close()
	go func() {
		for {
			c, err := owner.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				_, _ = c.Read(make([]byte, 4096))
				fmt.Fprint(c, "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 100\r\n\r\n{\"code\":")
				time.Sleep(50 * time.Millisecond)
				_ = c.Close()
			}(c)
		}
	}()
	target, _ := url.Parse("http://owner")
	h := New(nil, nil, nil, 1<<20)
	h.docs = docsfile.NewCodec(8<<20, 1<<20, 1<<10, 0).WithMediaLimit(4 << 20)
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", dir+"/o")
	}}
	proxy := &httputil.ReverseProxy{Transport: tr, FlushInterval: -1, Rewrite: func(pr *httputil.ProxyRequest) { pr.SetURL(target) }}
	mux := http.NewServeMux()
	mux.Handle("POST /api/assets", h.withUploadDeadline(proxy))
	ln, err := net.Listen("unix", dir+"/r")
	if err != nil {
		t.Skip(err)
	}
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()
	for range 3 {
		c, err := net.Dial("unix", dir+"/r")
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(c, "POST /api/assets?room=r HTTP/1.1\r\nHost: x\r\nContent-Length: 2000\r\n\r\n")
		_, _ = c.Write(make([]byte, 2000))
		time.Sleep(300 * time.Millisecond)
		_ = c.Close()
	}
	time.Sleep(300 * time.Millisecond)
	h.drains.mu.Lock()
	total := h.drains.total
	h.drains.mu.Unlock()
	if total != 0 {
		t.Fatalf("%d drain slots stay taken after a panic of the handler", total)
	}
}

func TestFreedSlotGoesToTheOldestWaiter(t *testing.T) {
	var u uploadSlots
	first := u.acquire("r", 1, 4)
	got := make(chan func(), 1)
	go func() { got <- u.acquireWait(context.Background(), "r", 1, 4) }()
	waitForQueue(&u, 1)
	first()
	if u.acquire("r", 1, 4) != nil {
		t.Fatal("a new request took the slot of a waiter")
	}
	release := <-got
	if release == nil {
		t.Fatal("the waiter got no slot")
	}
	release()
	if u.total != 0 {
		t.Fatalf("total = %d, want 0", u.total)
	}
}

func TestInformationalStatusTakesNoDrain(t *testing.T) {
	h := New(nil, nil, nil, 1<<20)
	h.docs = docsfile.NewCodec(8<<20, 1<<20, 1<<10, 0).WithMediaLimit(4 << 20)
	rec := httptest.NewRecorder()
	dw := &drainWriter{ResponseWriter: rec, h: h, d: &deadliner{rc: http.NewResponseController(rec)}, req: &http.Request{ContentLength: 1000}, verified: true}
	dw.WriteHeader(http.StatusContinue)
	if dw.release != nil || dw.wrote {
		t.Fatal("a 100 status counted as the final status")
	}
	dw.WriteHeader(http.StatusTooManyRequests)
	if dw.release == nil {
		t.Fatal("the final 429 after a 100 got no drain")
	}
	dw.release()
}

func TestWaiterThatLeavesKeepsNoSlot(t *testing.T) {
	var u uploadSlots
	first := u.acquire("r", 1, 4)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan func(), 1)
	go func() { done <- u.acquireWait(ctx, "r", 1, 4) }()
	waitForQueue(&u, 1)
	cancel()
	if <-done != nil {
		t.Fatal("a waiter whose context ended got a slot")
	}
	first()
	if u.total != 0 || len(u.queue) != 0 {
		t.Fatalf("total = %d, queue = %d, want 0 and 0", u.total, len(u.queue))
	}
}
