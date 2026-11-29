package relay

import (
	"bytes"
	"context"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const (
	// ctlQueueMax is the size of the ordered control queue of one connection.
	ctlQueueMax = 64
	// eventQueueMax is the size of the EVENT queue. An overflow closes the connection.
	eventQueueMax = 64
	// pongQueueMax is the size of the PONG queue. An overflow drops the oldest nonce.
	pongQueueMax = 8
)

const (
	// writeBytesPerSecond is the slowest peer rate that a write must survive.
	writeBytesPerSecond = 32 << 10
	// maxWriteTimeout bounds the time of one write, whatever its size.
	maxWriteTimeout = 10 * time.Minute
	// bigWriteBytes is the smallest write that can keep a ping from its pong.
	bigWriteBytes = 64 << 10
)

// writeTimeout is the time limit of one write of size bytes: the base, or the time that a peer
// of writeBytesPerSecond needs, but at most maxWriteTimeout.
func writeTimeout(base time.Duration, size int) time.Duration {
	scaled := time.Duration(size) * time.Second / writeBytesPerSecond
	return max(base, min(scaled, maxWriteTimeout))
}

const (
	// These constants bound the work of one writer round.
	replayChunkBytes   = 256 << 10
	replayChunkEntries = 256
	replayChunkSteps   = 4096
)

type ctlKind uint8

const (
	kindOther ctlKind = iota
	kindWelcome
	kindReset
	kindSynced
	kindSeedRequest
	kindSnapshotRequest
	kindHostVersion
	kindClose
)

// ctlItem is a queued control frame. A gated item waits until the connection
// has passed all log entries below after.
type ctlItem struct {
	frame []byte
	kind  ctlKind
	gated bool
	after uint64
	// closeCode and closeWhy are the close of a kindClose item.
	closeCode websocket.StatusCode
	closeWhy  string
}

func (it ctlItem) ready(cursor uint64) bool { return !it.gated || cursor >= it.after }

type outFrame struct {
	head, payload []byte
}

type bucket struct {
	tokens, burst, rate float64
	last                time.Time
}

func (b *bucket) allow(now time.Time) bool {
	b.tokens += now.Sub(b.last).Seconds() * b.rate
	if b.tokens > b.burst {
		b.tokens = b.burst
	}
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

type conn struct {
	rl  *Relay
	ws  *websocket.Conn
	raw net.Conn

	id         uint64
	done       chan struct{}
	once       sync.Once
	wake       chan struct{}
	writerDone chan struct{}

	// Set by the reader goroutine before the join and read-only after it.
	claims   Claims
	canWrite bool
	editor   string
	schema   uint64
	// counter is the connection counter of the page, from JOIN.
	counter uint64
	// claim holds the restore fields of JOIN and the raw token, only for a writer that sends an epoch
	// and a host version. restoreOK and restoreVersion are the answer of the restore check at the JOIN.
	claim        *restoreClaim
	joinEpoch    string
	restoreAsked bool
	restoreOK    bool
	// restoreUndecided is true when the check could not decide the claim at the JOIN (a host error or a timeout).
	restoreUndecided bool
	restoreVersion   string

	// Used by the reader goroutine only.
	joined     bool
	lastSeq    uint64
	violations int
	limiter    bucket
	authTimer  *time.Timer
	// clientErrors counts the CLIENT_ERROR frames of this connection.
	clientErrors uint64

	// writeSize is the size of the frame that the writer goroutine sends now, or 0. bigWriteEnd is
	// the end time (Unix nanoseconds) of the last write of bigWriteBytes or more.
	writeSize   atomic.Int64
	bigWriteEnd atomic.Int64

	timersMu  sync.Mutex
	timersOff bool
	expiry    *time.Timer
	pinger    *time.Timer

	room *room

	// Guarded by the room mutex.
	dead        bool
	closing     bool
	welcomed    bool
	synced      bool
	welcomeSent bool
	awReady     bool
	deliver     bool
	cursor      uint64
	toldGen     uint64
	toldState   roomState
	ctl         []ctlItem
	// closeReq is a queued close whose item reached the front of ctl. closeTimer is its time limit.
	closeReq   *ctlItem
	closeTimer *time.Timer
	events     [][]byte
	// storedFrame is the newest STORED frame that waits for a send.
	storedFrame []byte
	pongs       []uint64
	ackSeq      uint64
	ackNext     uint64
	ackDirty    bool
	awPending   map[uint64]awarenessEntry
	ids         map[uint64]struct{}
}

func newConn(rl *Relay, ws *websocket.Conn) *conn {
	return &conn{
		rl:         rl,
		id:         rl.nextConnID.Add(1),
		ws:         ws,
		done:       make(chan struct{}),
		wake:       make(chan struct{}, 1),
		writerDone: make(chan struct{}),
		limiter:    bucket{tokens: float64(rl.cfg.FrameBurst), burst: float64(rl.cfg.FrameBurst), rate: rl.cfg.FrameRate, last: time.Now()},
		awPending:  make(map[uint64]awarenessEntry),
		ids:        make(map[uint64]struct{}),
	}
}

func (c *conn) signal() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// shutdown starts the close handshake. It never blocks, so a caller can hold the room lock.
func (c *conn) shutdown(code websocket.StatusCode, why string) {
	c.once.Do(func() {
		close(c.done)
		go func() {
			// A peer that does not read blocks the close frame. The timer drops the socket.
			t := time.AfterFunc(c.rl.cfg.CloseGrace, func() {
				if c.raw != nil {
					_ = c.raw.Close()
				}
				_ = c.ws.CloseNow()
			})
			_ = c.ws.Close(code, why)
			t.Stop()
		}()
	})
}

func (c *conn) isDone() bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

func (c *conn) dropStale() {
	kept := c.ctl[:0]
	for _, it := range c.ctl {
		switch it.kind {
		case kindReset, kindSynced, kindSeedRequest, kindSnapshotRequest, kindHostVersion:
		default:
			kept = append(kept, it)
		}
	}
	c.ctl = kept
}

func (c *conn) run() {
	c.authTimer = time.AfterFunc(c.rl.cfg.AuthTimeout, func() { c.shutdown(statusTimeout, "join timeout") })
	defer c.finish()
	for {
		typ, msg, err := c.ws.Read(context.Background())
		if err != nil {
			return
		}
		if c.isDone() {
			continue
		}
		c.handleMessage(typ, msg)
	}
}

func (c *conn) finish() {
	c.authTimer.Stop()
	c.shutdown(websocket.StatusGoingAway, "closing")
	c.stopTimers()
	_ = c.ws.CloseNow()
	if c.room != nil {
		c.room.leave(c)
		<-c.writerDone
		if c.clientErrors > 0 {
			c.rl.log.Warn("client reported update errors", "file", c.claims.FileID, "user", c.claims.UserID, "count", c.clientErrors)
		}
	}
}

func (c *conn) stopTimers() {
	c.timersMu.Lock()
	defer c.timersMu.Unlock()
	c.timersOff = true
	if c.expiry != nil {
		c.expiry.Stop()
	}
	if c.pinger != nil {
		c.pinger.Stop()
	}
}

func (c *conn) handleMessage(typ websocket.MessageType, msg []byte) {
	if !c.joined {
		c.authTimer.Stop()
	}
	if typ != websocket.MessageBinary {
		c.shutdown(statusProtocol, "text message")
		return
	}
	if !c.limiter.allow(time.Now()) {
		c.shutdown(statusRateLimited, "rate limit")
		return
	}
	f, err := decodeClientFrame(msg)
	if err != nil {
		c.shutdown(statusProtocol, "malformed frame")
		return
	}
	if !c.joined {
		jf, ok := f.(*joinFrame)
		if !ok {
			c.shutdown(statusProtocol, "join expected")
			return
		}
		c.handleJoin(jf)
		return
	}
	c.handleFrame(f)
}

func (c *conn) handleJoin(jf *joinFrame) {
	claims, code, why := c.checkJoin(jf)
	if code != 0 {
		c.shutdown(code, why)
		return
	}
	accepted := claims.Accepted
	claims.Accepted, claims.Allowed = nil, nil
	c.applyJoin(jf, claims)

	if !c.joinRoom(jf, claims.FileID, accepted) {
		return
	}
	c.ws.SetReadLimit(int64(c.rl.cfg.MaxFrameBytes) + frameOverhead)
	c.rl.log.Debug("connection joined", "file", claims.FileID, "user", claims.UserID, "write", c.canWrite)
	go c.writeLoop()
	c.timersMu.Lock()
	defer c.timersMu.Unlock()
	if !c.timersOff {
		c.expiry = time.AfterFunc(time.Until(claims.ExpiresAt), func() { c.shutdown(statusBadToken, "token expired") })
		c.pinger = time.AfterFunc(c.rl.cfg.PingInterval, c.ping)
	}
}

func (c *conn) checkJoin(jf *joinFrame) (claims Claims, code websocket.StatusCode, why string) {
	if jf.version != protocolVersion {
		return claims, statusTooOld, "unsupported version"
	}
	claims, err := c.rl.verifier.Verify(jf.token)
	if err != nil || !validFileID(claims.FileID) || claims.UserID == "" ||
		claims.ExpiresAt.IsZero() || !claims.ExpiresAt.After(time.Now()) {
		return claims, statusBadToken, "invalid token"
	}
	if c.rl.owns != nil && !c.rl.owns(claims.FileID) {
		return claims, statusWrongHost, "wrong replica"
	}
	if claims.Allowed != nil && !claims.Allowed() {
		return claims, statusForbidden, "WOPISrc of the room differs"
	}
	code, why = c.checkEditor(jf, claims)
	return claims, code, why
}

func (c *conn) checkEditor(jf *joinFrame, claims Claims) (code websocket.StatusCode, why string) {
	maxSchema, known := c.rl.cfg.Editors[jf.editor]
	if !known {
		return statusEditor, "unknown editor"
	}
	if claims.Editor != "" && jf.editor != claims.Editor {
		return statusEditor, "editor of the file differs"
	}
	if jf.schema == 0 || jf.schema > maxSchema {
		return statusTooOld, "schema not accepted"
	}
	return 0, ""
}

func (c *conn) applyJoin(jf *joinFrame, claims Claims) {
	c.claims = claims
	c.canWrite = claims.CanWrite
	c.editor, c.schema = jf.editor, jf.schema
	c.counter = jf.counter
	if validEpoch(jf.epoch) {
		c.joinEpoch = jf.epoch
	}
	if c.canWrite && c.joinEpoch != "" && jf.hostVersion != "" {
		c.claim = &restoreClaim{
			token: jf.token, epoch: jf.epoch, instance: jf.instance, next: jf.next,
			hostVersion: jf.hostVersion, unsaved: jf.unsaved,
		}
	}
}

func (c *conn) joinRoom(jf *joinFrame, fileID string, accepted func() Admission) bool {
	for {
		rm := c.rl.getRoom(fileID)
		if rm == nil {
			c.shutdown(statusRoomMoves, "server stops")
			return false
		}
		if !c.askRestore(rm) {
			return false
		}
		res := rm.join(c, jf, accepted)
		if res.retry {
			continue
		}
		if res.code != 0 {
			c.shutdown(res.code, res.why)
			return false
		}
		return true
	}
}

func (c *conn) ping() {
	start := time.Now()
	busyAtStart := c.writeSize.Load() > 0
	ctx, cancel := context.WithTimeout(context.Background(), c.rl.cfg.PingTimeout)
	err := c.ws.Ping(ctx)
	cancel()
	// A long write holds the socket: the ping cannot go out, or its pong waits behind the frame.
	// The time limit of the write closes a dead peer.
	if err != nil && !busyAtStart && c.writeSize.Load() == 0 && c.bigWriteEnd.Load() < start.UnixNano() {
		c.shutdown(websocket.StatusGoingAway, "ping timeout")
		return
	}
	c.timersMu.Lock()
	defer c.timersMu.Unlock()
	if !c.timersOff {
		c.pinger = time.AfterFunc(c.rl.cfg.PingInterval, c.ping)
	}
}

func (c *conn) handleFrame(f any) {
	rm := c.room
	switch f := f.(type) {
	case *updateFrame:
		if f.seq != c.lastSeq+1 {
			c.shutdown(statusProtocol, "sequence gap")
			return
		}
		c.lastSeq = f.seq
		if len(f.update) == 0 {
			c.shutdown(statusProtocol, "empty update")
			return
		}
		// The slice points into the read buffer. The log keeps a copy of exact size.
		f.update = bytes.Clone(f.update)
		if code := rm.update(c, f); code != 0 {
			c.shutdown(code, "update refused")
		}
	case *awarenessFrame:
		cfg := &c.rl.cfg
		if len(f.data) > cfg.MaxClientIDs*cfg.MaxAwarenessBytes {
			c.shutdown(statusProtocol, "awareness frame too large")
			return
		}
		entries, err := decodeAwareness(f.data, cfg.MaxClientIDs)
		if err != nil {
			c.shutdown(statusProtocol, "malformed awareness")
			return
		}
		c.awareness(entries)
	case *seededFrame:
		if c.rejectReader() {
			return
		}
		rm.seeded(c, f)
	case *snapshotFrame:
		if c.rejectReader() {
			return
		}
		f.state = bytes.Clone(f.state)
		rm.snapshot(c, f)
	case *pingFrame:
		rm.mu.Lock()
		rm.pushPong(c, f.nonce)
		rm.mu.Unlock()
	case *clientErrorFrame:
		rm.clientError(c, f)
	default:
		c.shutdown(statusProtocol, "unexpected frame")
	}
}

// rejectReader counts a writer-only frame of a reader as a violation.
func (c *conn) rejectReader() bool {
	if c.canWrite {
		return false
	}
	c.room.mu.Lock()
	code := c.room.violation(c)
	c.room.mu.Unlock()
	if code != 0 {
		c.shutdown(code, "no permission")
	}
	return true
}

func (c *conn) awareness(entries []awarenessEntry) {
	user := awarenessUser{ID: c.claims.UserID, Name: c.claims.UserName}
	kept := entries[:0]
	for _, e := range entries {
		if e.clock >= maxUint {
			continue
		}
		state, remove, ok := rewriteAwarenessState(e.state, user, c.rl.cfg.MaxAwarenessBytes)
		if !ok {
			continue
		}
		if remove {
			state = nil
		}
		e.state = state
		kept = append(kept, e)
	}
	c.room.applyAwareness(c, kept)
}

// ackReady tells if the ACK of c can go out. The entries of others below its next
// must go first. Entries of c itself need no wait: the connection never gets them.
func (r *room) ackReady(c *conn) bool {
	if !c.deliver || c.cursor >= c.ackNext {
		return true
	}
	if c.cursor < r.log.floor {
		return false
	}
	for i := c.cursor; i < c.ackNext; i++ {
		if r.log.at(i).sender != c.id {
			return false
		}
	}
	return true
}

type collectBudget struct {
	out     []outFrame
	bytes   int
	entries int
	steps   int
}

func (b *collectBudget) spent() bool {
	return b.bytes <= 0 || b.entries <= 0 || b.steps <= 0
}

// collect builds the next frames of one connection. It copies no update bytes.
// The second result tells that more work remains after the frames.
func (r *room) collect(c *conn) (out []outFrame, again bool, closeNow *ctlItem) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if c.dead {
		return nil, false, nil
	}
	b := &collectBudget{bytes: replayChunkBytes, entries: replayChunkEntries, steps: replayChunkSteps}
	for {
		moved := false
		// PONG and EVENT do not wait for the replay. They follow WELCOME.
		if c.welcomeSent && r.collectSideFramesLocked(c, b) {
			moved = true
		}
		if r.collectCtlLocked(c, b) {
			moved = true
		}
		// The ACK follows the entries below its next, so the client then holds all entries of others below it.
		if c.ackDirty && r.ackReady(c) {
			b.out = append(b.out, outFrame{head: encodeAck(c.ackSeq, c.ackNext)})
			c.ackDirty = false
			moved = true
		}
		if c.awReady && len(c.awPending) > 0 {
			data := encodeAwareness(sortedAwareness(c.awPending))
			b.out = append(b.out, outFrame{head: encodeServerAwareness(data)})
			clear(c.awPending)
			moved = true
		}
		if c.deliver && c.cursor < r.log.head() && r.collectEntriesLocked(c, b) {
			moved = true
		}
		if !moved {
			return b.out, false, c.closeReq
		}
		if b.spent() {
			return b.out, true, nil
		}
	}
}

func (r *room) collectSideFramesLocked(c *conn, b *collectBudget) bool {
	moved := false
	for _, n := range c.pongs {
		b.out = append(b.out, outFrame{head: encodePong(n)})
		moved = true
	}
	c.pongs = c.pongs[:0]
	for _, e := range c.events {
		b.out = append(b.out, outFrame{head: e})
		moved = true
	}
	c.events = nil
	if c.storedFrame != nil {
		b.out = append(b.out, outFrame{head: c.storedFrame})
		c.storedFrame = nil
		moved = true
	}
	return moved
}

func (r *room) collectCtlLocked(c *conn, b *collectBudget) bool {
	moved := false
	for len(c.ctl) > 0 && c.ctl[0].ready(c.cursor) {
		it := c.ctl[0]
		c.ctl = c.ctl[1:]
		if len(c.ctl) == 0 {
			c.ctl = nil
		}
		if it.kind == kindClose {
			c.closeReq = &it
			break
		}
		frame := it.frame
		if it.kind == kindSynced && r.log.floor > it.after {
			// A snapshot moved the floor during the replay. The client got STATE with k = floor.
			frame = encodeSynced(r.log.floor)
		}
		b.out = append(b.out, outFrame{head: frame})
		switch it.kind {
		case kindWelcome:
			c.welcomeSent = true
		case kindSynced:
			c.awReady = true
		}
		moved = true
	}
	return moved
}

func (r *room) collectEntriesLocked(c *conn, b *collectBudget) bool {
	moved := false
	limit := r.log.head()
	if len(c.ctl) > 0 && c.ctl[0].gated && c.ctl[0].after < limit {
		limit = c.ctl[0].after
	}
	if c.cursor < r.log.floor {
		b.out = append(b.out, outFrame{head: stateHead(r.log.floor, len(r.log.base)), payload: r.log.base})
		b.bytes -= len(r.log.base)
		c.cursor = r.log.floor
		moved = true
	}
	for c.cursor < limit && b.bytes > 0 && b.entries > 0 && b.steps > 0 {
		e := r.log.at(c.cursor)
		if e.sender != c.id {
			b.out = append(b.out, outFrame{head: entryHead(c.cursor, len(e.update)), payload: e.update})
			b.bytes -= len(e.update) + 16
			b.entries--
		}
		c.cursor++
		b.steps--
		moved = true
	}
	return moved
}

func (c *conn) writeLoop() {
	defer close(c.writerDone)
	for {
		if c.isDone() {
			return
		}
		out, again, closeNow := c.room.collect(c)
		if len(out) == 0 && !again && closeNow == nil {
			select {
			case <-c.wake:
				continue
			case <-c.done:
				return
			}
		}
		for _, o := range out {
			if err := c.send(o); err != nil {
				c.shutdown(statusOverloaded, "write failed")
				return
			}
		}
		if closeNow != nil {
			c.shutdown(closeNow.closeCode, closeNow.closeWhy)
			return
		}
	}
}

func (c *conn) send(o outFrame) error {
	size := len(o.head) + len(o.payload)
	ctx, cancel := context.WithTimeout(context.Background(), writeTimeout(c.rl.cfg.WriteTimeout, size))
	defer cancel()
	c.writeSize.Store(int64(size))
	defer func() {
		if size >= bigWriteBytes {
			c.bigWriteEnd.Store(time.Now().UnixNano())
		}
		c.writeSize.Store(0)
	}()
	w, err := c.ws.Writer(ctx, websocket.MessageBinary)
	if err != nil {
		return err
	}
	if _, err := w.Write(o.head); err != nil {
		_ = w.Close()
		return err
	}
	if len(o.payload) > 0 {
		if _, err := w.Write(o.payload); err != nil {
			_ = w.Close()
			return err
		}
	}
	return w.Close()
}
