package fileapi

import (
	"context"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// maxUploadsPerRoom and maxUploadsPerProcess cap the uploads in flight, so that slow bodies cannot hold many connections.
	maxUploadsPerRoom    = 4
	maxUploadsPerProcess = 64
	// maxLargeUploadsPerRoom and maxLargeUploadsPerProcess cap the uploads of a body above the image limit.
	// Each of them holds a buffer of its full size.
	maxLargeUploadsPerRoom    = 1
	maxLargeUploadsPerProcess = 8
	// largeSlotWait is the longest time that a large upload waits for a free slot before it gets 429. A wait does not read the body.
	largeSlotWait = 45 * time.Second
	// maxLargeWaitersPerRoom and maxLargeWaitersPerProcess cap the large uploads that wait for a slot. The next ones get 429 at once.
	maxLargeWaitersPerRoom    = 2
	maxLargeWaitersPerProcess = 16
	// maxDrainsPerRoom and maxDrainsPerProcess cap the early answers that read and drop the rest of their body.
	maxDrainsPerRoom    = 4
	maxDrainsPerProcess = 16
	// maxUnverifiedDrains caps the drains of the requests with no valid token. They have no room.
	maxUnverifiedDrains = 2
	// drainIdle is the longest time that a drain waits for the next bytes of a body.
	drainIdle = 5 * time.Second
	// drainChunk is the most bytes that a drain reads before it sets the idle deadline again.
	drainChunk = 256 << 10
	// shutdownDrainGrace is the time that an answer of a stopping server has to read the body that still comes, so that the browser shows it.
	shutdownDrainGrace = 2 * time.Second
	// drainMargin is added to the media limit to give the most bytes that an early answer reads and drops.
	drainMargin = 1 << 20
)

// uploadSlots counts the uploads in flight, for each room and for the process. A freed slot goes to the
// oldest waiter that can use it, so a new request cannot take it first.
type uploadSlots struct {
	mu      sync.Mutex
	perRoom map[string]int
	total   int
	queue   []*slotWaiter
}

type slotWaiter struct {
	room              string
	roomCap, totalCap int
	granted           chan func()
}

// acquire takes a slot for room. It returns nil when a cap is reached.
func (u *uploadSlots) acquire(room string, roomCap, totalCap int) (release func()) {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.take(room, roomCap, totalCap)
}

// acquireWait takes a slot for room as soon as one is free. It returns nil when ctx ends first.
func (u *uploadSlots) acquireWait(ctx context.Context, room string, roomCap, totalCap int) (release func()) {
	u.mu.Lock()
	if release = u.take(room, roomCap, totalCap); release != nil {
		u.mu.Unlock()
		return release
	}
	w := &slotWaiter{room: room, roomCap: roomCap, totalCap: totalCap, granted: make(chan func(), 1)}
	u.queue = append(u.queue, w)
	u.mu.Unlock()
	select {
	case release = <-w.granted:
		return release
	case <-ctx.Done():
	}
	u.mu.Lock()
	if i := slices.Index(u.queue, w); i >= 0 {
		u.queue = slices.Delete(u.queue, i, i+1)
		u.mu.Unlock()
		return nil
	}
	u.mu.Unlock()
	(<-w.granted)()
	return nil
}

func (u *uploadSlots) take(room string, roomCap, totalCap int) (release func()) {
	if u.total >= totalCap || u.perRoom[room] >= roomCap {
		return nil
	}
	if u.perRoom == nil {
		u.perRoom = map[string]int{}
	}
	u.perRoom[room]++
	u.total++
	return func() {
		u.mu.Lock()
		defer u.mu.Unlock()
		u.total--
		if u.perRoom[room]--; u.perRoom[room] == 0 {
			delete(u.perRoom, room)
		}
		u.dispatch()
	}
}

// dispatch gives the free slots to the waiters in the order of their arrival. The caller holds the lock.
func (u *uploadSlots) dispatch() {
	for i := 0; i < len(u.queue); {
		w := u.queue[i]
		if release := u.take(w.room, w.roomCap, w.totalCap); release != nil {
			w.granted <- release
			u.queue = slices.Delete(u.queue, i, i+1)
			continue
		}
		i++
	}
}

// deadliner sets the read deadline of one upload request. After stop, it sets no more deadline.
type deadliner struct {
	mu      sync.Mutex
	rc      *http.ResponseController
	stopped bool
	graced  bool
	noDrain bool
}

// skipDrain tells that the rest of the body is of no use: the read of it failed.
func (d *deadliner) skipDrain() {
	if d == nil {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.noDrain = true
}

func (d *deadliner) drains() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return !d.noDrain
}

func (d *deadliner) set(t time.Time) {
	if d == nil {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if !d.stopped {
		// Not every ResponseWriter can set a deadline, and the server default then stays.
		_ = d.rc.SetReadDeadline(t)
	}
}

// stop ends the read of the body now and keeps it ended.
func (d *deadliner) stop() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopped = true
	if !d.graced {
		_ = d.rc.SetReadDeadline(time.Now())
	}
}

// grace gives the read of the body one last deadline, also after stop. Neither set nor stop changes it after that.
func (d *deadliner) grace(t time.Time) {
	if d == nil {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopped, d.graced = true, true
	_ = d.rc.SetReadDeadline(t)
}

type deadlinerKey struct{}

func deadlineOf(ctx context.Context) *deadliner {
	d, _ := ctx.Value(deadlinerKey{}).(*deadliner)
	return d
}

// withUploadDeadline wraps the upload route. It runs outside the peers middleware, so the replica that
// receives a body and forwards it to the owner also has the long deadline of an upload. CancelUploads
// ends the read of each body in progress.
func (h *Handler) withUploadDeadline(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d := &deadliner{rc: http.NewResponseController(w)}
		window := assetUploadTimeout
		if h.docs != nil && r.ContentLength > h.docs.ImageLimit() {
			window += time.Duration((r.ContentLength+1<<20-1)>>20)*largeUploadPerMiB + h.largeWait
		}
		d.set(time.Now().Add(window))
		stopped := make(chan struct{})
		cancel := context.AfterFunc(h.uploadCtx, func() {
			defer close(stopped)
			d.stop()
		})
		defer func() {
			if !cancel() {
				<-stopped
			}
		}()
		dw := &drainWriter{ResponseWriter: w, h: h, d: d, req: r}
		dw.room, dw.verified = h.verifiedRoom(r)
		if h.docs != nil && r.ContentLength > h.drainBound() {
			w.Header().Set("Connection", "close")
		}
		r = r.WithContext(context.WithValue(r.Context(), deadlinerKey{}, d))
		r.Body = &countedBody{ReadCloser: r.Body, n: &dw.read}
		completed := false
		defer func() { dw.finish(completed) }()
		next.ServeHTTP(dw, r)
		completed = true
	})
}

// verifiedRoom gives the file id of the token of the request. The client sets the room parameter, so the drain caps do not use it.
func (h *Handler) verifiedRoom(r *http.Request) (room string, ok bool) {
	token, found := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !found || h.sessions == nil {
		return "", false
	}
	claims, err := h.sessions.Verify(token)
	if err != nil {
		return "", false
	}
	return claims.FileID, true
}

// drainBound is the most bytes of a body that an answer reads and drops: the media limit and a margin.
func (h *Handler) drainBound() int64 { return h.docs.MediaLimit() + drainMargin }

type countedBody struct {
	io.ReadCloser
	n *atomic.Int64
}

// Close does nothing: httputil.ReverseProxy closes the body of its request, and a close of the server body stops the drain.
// The server closes the real body when the handler returns.
func (b *countedBody) Close() error { return nil }

func (b *countedBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.n.Add(int64(n))
	return n, err
}

// drainWriter wraps the response of an upload. An answer with an error status that comes before the end of the body must be complete
// at once, and the server must then read and drop the rest of the body, so that a browser that still sends shows the answer: Firefox
// reports a network error when the server closes the connection under its body. The drain has bounds: a body above drainBound, and a
// request when too many drains run, get the answer and a closed connection. A server that stops drains for a short grace time only.
type drainWriter struct {
	http.ResponseWriter
	h        *Handler
	d        *deadliner
	req      *http.Request
	room     string
	verified bool
	read     atomic.Int64
	wrote    bool
	status   int
	release  func()
}

func (w *drainWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *drainWriter) WriteHeader(code int) {
	if code >= 100 && code < 200 && code != http.StatusSwitchingProtocols {
		w.ResponseWriter.WriteHeader(code)
		return
	}
	if !w.wrote {
		w.wrote, w.status = true, code
		if code >= http.StatusBadRequest && w.req.ContentLength > 0 && w.h.docs != nil && w.req.ContentLength <= w.h.drainBound() && w.d.drains() {
			roomCap := w.h.drainRoomCap
			if !w.verified {
				roomCap = min(roomCap, maxUnverifiedDrains)
			}
			if w.release = w.h.drains.acquire(w.room, roomCap, w.h.drainTotalCap); w.release != nil {
				_ = http.NewResponseController(w.ResponseWriter).EnableFullDuplex()
			} else {
				w.Header().Set("Connection", "close")
			}
		}
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *drainWriter) Write(p []byte) (int, error) {
	if !w.wrote {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(p)
}

// finish reads and drops the rest of the body. It gives the slot back also when the handler panics, and then it reads nothing.
func (w *drainWriter) finish(completed bool) {
	if w.release == nil {
		return
	}
	defer w.release()
	if !completed {
		return
	}
	if http.NewResponseController(w.ResponseWriter).Flush() != nil {
		return
	}
	left := w.req.ContentLength - w.read.Load()
	hardEnd := time.Now().Add(assetUploadTimeout + time.Duration((left+1<<20-1)>>20)*largeUploadPerMiB)
	if w.status == http.StatusServiceUnavailable && w.h.uploadCtx.Err() != nil {
		w.d.grace(time.Now().Add(shutdownDrainGrace))
	}
	for left > 0 && w.d.drains() {
		w.d.set(minTime(time.Now().Add(min(w.h.largeStep, w.h.drainIdle)), hardEnd))
		n, err := io.CopyN(io.Discard, w.req.Body, min(left, int64(min(w.h.largeChunk, drainChunk))))
		if err != nil {
			return
		}
		left -= n
	}
}

// CancelUploads ends each upload in progress and refuses the next ones. The server calls it at the start of its shutdown.
func (h *Handler) CancelUploads() { h.cancelUploads() }
