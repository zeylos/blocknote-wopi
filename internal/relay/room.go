package relay

import (
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

type roomState uint8

const (
	stateSolo    roomState = 0
	stateWaiting roomState = 1
	stateLive    roomState = 2
)

func (s roomState) String() string {
	switch s {
	case stateSolo:
		return "solo"
	case stateWaiting:
		return "waiting"
	}
	return "live"
}

const (
	statusOverloaded  = websocket.StatusCode(1013)
	statusTooBig      = websocket.StatusCode(1009)
	statusProtocol    = websocket.StatusCode(4400)
	statusBadToken    = websocket.StatusCode(4401)
	statusForbidden   = websocket.StatusCode(4403)
	statusTimeout     = websocket.StatusCode(4408)
	statusEditor      = websocket.StatusCode(4409)
	statusRoomMoves   = websocket.StatusCode(4410)
	statusReplaced    = websocket.StatusCode(4411)
	statusWrongHost   = websocket.StatusCode(4421)
	statusTooOld      = websocket.StatusCode(4426)
	statusRateLimited = websocket.StatusCode(4429)
)

type room struct {
	rl       *Relay
	id       string
	instance string

	// mu guards all fields below. It is never held across a socket write or a
	// call that can block. The RoomEvents calls run under it to keep their order.
	mu   sync.Mutex
	dead bool
	// discarded is true for a room that DiscardRoom removed. The leave of its connections is no event
	// for the RoomEvents: a new room of the same file can exist, and the stale leave must not reach it.
	discarded bool
	gen       uint64
	epoch     string
	state     roomState
	editor    string
	schema    uint64
	hasEditor bool
	log       logStore
	conns     map[*conn]struct{}
	order     []*conn
	seeder    *conn
	seed      seedTimers
	syncer    *conn
	snap      snapState
	snapSeq   uint64
	aw        map[uint64]*awarenessBinding
	reserved  map[uint64]idReservation
	reserveNo uint64
	skipReset *conn
	// edited is true when the log of the current history holds an UPDATE that is not part of the seed.
	edited bool
	// stored is the log position of the last pushed file that the room accepted in this history.
	stored uint64
	// storedSession and storedN name the push that made the stored file.
	storedSession string
	storedN       uint64
	// exit is the file of a push at page close that came before the first edit. The next edit of its session stores it.
	exit *exitCandidate
	// hostVer is the last host-version event of this epoch and instance. A new epoch forgets it.
	hostVer *HostVersion
	// seedBase is the host version that the seeder loaded for the seed in progress.
	seedBase *seedBase
	// restore is set while the seed in progress is a restore seed.
	restore *restoreInfo
	// restoreLost counts the lost restore seeds of each session key in the present wait, and
	// restoreFails counts all of them. A new file seed, a live room, or a new wait clears them.
	restoreLost  map[string]int
	restoreFails int
	// waitTimer ends the wait for a seeder. waitSeq tells a timer callback that its wait is over.
	waitTimer *time.Timer
	// waitEnd is when waitTimer fires. waitExtended holds the session keys that already moved it for an
	// undecided claim in the present wait.
	waitEnd      time.Time
	waitExtended map[string]bool
	waitSeq      uint64

	emptyTimer *time.Timer
	emptySeq   uint64

	clientErrors atomic.Uint64
}

func newRoom(rl *Relay, id string) *room {
	return &room{
		rl:       rl,
		id:       id,
		instance: randomHex(8),
		conns:    make(map[*conn]struct{}),
		aw:       make(map[uint64]*awarenessBinding),
	}
}

type joinResult struct {
	retry bool
	code  websocket.StatusCode
	why   string
}

func (r *room) join(c *conn, jf *joinFrame, accepted func() Admission) joinResult {
	r.mu.Lock()
	defer r.mu.Unlock()
	if res, refused := r.joinRefusalLocked(c); refused {
		return res
	}
	if accepted != nil {
		switch accepted() {
		case AdmitWOPISrc:
			return joinResult{code: statusForbidden, why: "WOPISrc of the room differs"}
		case AdmitEditor:
			return joinResult{code: statusEditor, why: "editor mismatch"}
		}
	}
	r.registerLocked(c)
	r.joinRolesLocked(c)
	r.welcomeLocked(c, jf)
	return joinResult{}
}

func (r *room) joinRefusalLocked(c *conn) (joinResult, bool) {
	if r.dead {
		return joinResult{retry: true}, true
	}
	if r.rl.closing.Load() {
		return joinResult{code: statusRoomMoves, why: "server stops"}, true
	}
	if r.hasEditor {
		if c.editor != r.editor {
			return joinResult{code: statusEditor, why: "editor mismatch"}, true
		}
		if c.schema < r.schema {
			return joinResult{code: statusTooOld, why: "schema too old"}, true
		}
	}
	if r.sessionRefused(c) {
		return joinResult{code: statusReplaced, why: "a newer connection of this session exists"}, true
	}
	r.replaceSession(c)
	if len(r.conns) >= r.rl.cfg.MaxConnsPerRoom {
		return joinResult{code: statusOverloaded, why: "room full"}, true
	}
	if r.userConnsLocked(c.claims.UserID) >= r.rl.cfg.MaxConnsPerUser {
		return joinResult{code: statusOverloaded, why: "room full"}, true
	}
	return joinResult{}, false
}

func (r *room) userConnsLocked(userID string) int {
	n := 0
	for o := range r.conns {
		if o.claims.UserID == userID {
			n++
		}
	}
	return n
}

func (r *room) registerLocked(c *conn) {
	r.emptySeq++
	if r.emptyTimer != nil {
		r.emptyTimer.Stop()
		r.emptyTimer = nil
	}
	c.room = r
	c.joined = true
	r.conns[c] = struct{}{}
	r.order = append(r.order, c)
	r.rl.events.OnJoin(c.claims.FileID, c.claims.UserID, c.canWrite)
}

func (r *room) joinRolesLocked(c *conn) {
	if c.canWrite && r.hasEditor && c.schema > r.schema {
		r.schema = c.schema
		r.enforceGate(c)
	}
	if c.canWrite && (r.state == stateSolo || r.idleWait()) {
		r.writerArrives(c)
	}
}

func (r *room) welcomeLocked(c *conn, jf *joinFrame) {
	resume := false
	if r.state == stateLive {
		resume = jf.instance == r.instance && jf.epoch == r.epoch &&
			jf.next >= r.log.floor && jf.next <= r.log.head()
		c.deliver = true
		if resume {
			c.cursor = jf.next
		}
	}
	c.toldGen, c.toldState = r.gen, r.state
	c.welcomed = true
	r.push(c, ctlItem{kind: kindWelcome, frame: encodeWelcome(c.canWrite, r.instance, r.gen, r.epoch, r.state, resume, r.stored, r.seeder == c && r.restore != nil)})
	if r.state == stateLive {
		r.pushSynced(c)
		if r.hostVer != nil {
			r.pushHostVersion(c, *r.hostVer)
		}
		r.electSyncer()
	}
	if r.seeder == c {
		r.push(c, ctlItem{kind: kindSeedRequest, frame: encodeSeedRequest(r.gen, r.seedMode())})
	}
	if r.state == stateLive {
		r.loadAwareness(c)
	}
}

// sessionRefused tells that a live connection of the session of c has a counter
// that is not below the counter of c. A late JOIN of an abandoned socket must not
// replace the socket that the page uses now.
func (r *room) sessionRefused(c *conn) bool {
	if c.claims.SessionID == "" {
		return false
	}
	for _, o := range r.order {
		if o.claims.SessionID == c.claims.SessionID && !o.dead && o.counter >= c.counter {
			return true
		}
	}
	return false
}

// replaceSession closes each live connection that has the session of c. One
// session is one page, so a newer JOIN with the same token means that the old
// socket is dead, even when the network has not told the server yet.
func (r *room) replaceSession(c *conn) {
	if c.claims.SessionID == "" {
		return
	}
	for _, o := range append([]*conn(nil), r.order...) {
		if o.claims.SessionID == c.claims.SessionID && !o.dead {
			r.kick(o, statusReplaced, "session replaced")
			r.leaveLocked(o)
		}
	}
}

func (r *room) leave(c *conn) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.leaveLocked(c)
}

func (r *room) leaveLocked(c *conn) {
	if c.dead {
		return
	}
	c.dead = true
	if c.closeTimer != nil {
		c.closeTimer.Stop()
	}
	delete(r.conns, c)
	for i, o := range r.order {
		if o == c {
			r.order = append(r.order[:i], r.order[i+1:]...)
			break
		}
	}
	empty := len(r.conns) == 0
	if !r.discarded {
		r.rl.events.OnLeave(c.claims.FileID, c.claims.UserID, empty)
	}

	r.dropAwarenessLocked(c)
	r.releaseRolesLocked(c)
	if empty && !r.dead {
		r.emptySeq++
		seq := r.emptySeq
		r.emptyTimer = time.AfterFunc(r.rl.cfg.EmptyRoomTTL, func() { r.expire(seq) })
	}
}

func (r *room) expire(seq uint64) {
	r.mu.Lock()
	if r.dead || len(r.conns) > 0 || seq != r.emptySeq {
		r.mu.Unlock()
		return
	}
	r.dead = true
	r.stopTimers()
	r.mu.Unlock()
	r.rl.removeRoom(r)
}

// retire marks an empty room as dead. The caller holds the relay lock.
func (r *room) retire() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dead || len(r.conns) > 0 {
		return false
	}
	r.dead = true
	r.stopTimers()
	return true
}

func (r *room) stopTimers() {
	if r.emptyTimer != nil {
		r.emptyTimer.Stop()
	}
	r.stopSeedTimers()
	r.stopWait()
	r.closeSnapshot()
}

// stop closes all connections for a relay shutdown. A dead room arms no timer.
func (r *room) stop() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.dead = true
	r.emptySeq++
	r.stopTimers()
	for c := range r.conns {
		c.closing = true
		c.shutdown(statusRoomMoves, "server stops")
	}
}

func (r *room) closeAll(code websocket.StatusCode, why string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for c := range r.conns {
		c.closing = true
		c.shutdown(code, why)
	}
}

// queueCloseAll queues a close behind the ordered items of each connection. It returns the
// connections that it queued. A connection that does not drain in CloseGrace closes anyway.
func (r *room) queueCloseAll(code websocket.StatusCode, why string) []*conn {
	r.mu.Lock()
	defer r.mu.Unlock()
	var queued []*conn
	for _, c := range r.order {
		if c.dead || c.closing {
			continue
		}
		c.closing = true
		c.ctl = append(c.ctl, ctlItem{kind: kindClose, closeCode: code, closeWhy: why})
		c.closeTimer = time.AfterFunc(r.rl.cfg.CloseGrace, func() { c.shutdown(code, why) })
		c.signal()
		queued = append(queued, c)
	}
	return queued
}

func (r *room) broadcast(frame []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, c := range r.order {
		r.pushEvent(c, frame)
	}
}

// reseed starts a new seed of a room that is live or in a seed. fn runs under
// the same lock, so nobody sees the new gen before fn ends.
func (r *room) reseed(fn func()) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dead || r.state == stateSolo {
		return false
	}
	r.restartSeed()
	if fn != nil {
		fn()
	}
	return true
}

func (r *room) ifEpoch(epoch string, fn func()) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dead || r.state != stateLive || epoch == "" || r.epoch != epoch {
		return false
	}
	fn()
	return true
}

// exitCandidate is the deferred store of a push at page close.
type exitCandidate struct {
	session string
	n       uint64
	pos     uint64
	store   StoreFunc
}

// clearStored forgets the edit flag, the stored file, the exit candidate, and the host version. A new history starts.
func (r *room) clearStored() {
	r.hostVer, r.seedBase = nil, nil
	r.edited = false
	r.stored = 0
	r.storedSession, r.storedN = "", 0
	r.exit = nil
}

// markStored records a stored file and tells all connections. The caller holds the room lock.
func (r *room) markStored(pos uint64, session string, n uint64) {
	r.stored, r.storedSession, r.storedN = pos, session, n
	r.exit = nil
	frame := encodeStored(r.gen, pos)
	for _, c := range r.order {
		r.pushStored(c, frame)
	}
}

// ifEdited is ifEpoch that also needs an edit in the history of the room and a
// position that is not below the stored position. When fn returns true, the
// position becomes the stored position and the room tells all connections.
func (r *room) ifEdited(epoch string, p Push, fn StoreFunc) PushResult {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dead || r.state != stateLive || epoch == "" || r.epoch != epoch {
		return PushStale
	}
	// A position above the head cannot be true. The clamp stops a client from locking the room against all later pushes.
	pos := min(p.Pos, r.log.head())
	if !r.edited {
		if p.Exit && p.Session != "" && p.Later != nil {
			r.exit = &exitCandidate{session: p.Session, n: p.N, pos: pos, store: p.Later}
		}
		return PushUnedited
	}
	if pos < r.stored {
		return PushOlder
	}
	// Two pushes of one page can name one position. The push counter tells which one is the newer.
	if pos == r.stored && p.Session != "" && p.Session == r.storedSession && p.N < r.storedN {
		return PushOlder
	}
	if fn(pos, r.instance) {
		r.markStored(pos, p.Session, p.N)
	}
	return PushStored
}

func (r *room) info() RoomInfo {
	r.mu.Lock()
	defer r.mu.Unlock()
	in := RoomInfo{
		Instance:     r.instance,
		Gen:          r.gen,
		Epoch:        r.epoch,
		State:        r.state.String(),
		Head:         r.log.head(),
		Floor:        r.log.floor,
		Entries:      len(r.log.entries),
		Bytes:        r.log.size(),
		Editor:       r.editor,
		Schema:       r.schema,
		Conns:        len(r.conns),
		ClientErrors: r.clientErrors.Load(),
		Snapshotting: r.snap.open,
		Edited:       r.edited,
		Stored:       r.stored,
	}
	for c := range r.conns {
		if c.canWrite {
			in.Writers++
		} else {
			in.Readers++
		}
	}
	if r.syncer != nil {
		in.SyncerUserID = r.syncer.claims.UserID
	}
	if r.seeder != nil {
		in.SeederUserID = r.seeder.claims.UserID
		in.SeederSessionID = r.seeder.claims.SessionID
	}
	return in
}

func (r *room) kick(c *conn, code websocket.StatusCode, why string) {
	c.closing = true
	c.shutdown(code, why)
}

// enforceGate closes the connections that the version gate no longer accepts.
func (r *room) enforceGate(keep *conn) {
	for _, c := range r.order {
		if c == keep || c.closing {
			continue
		}
		if c.editor != r.editor {
			r.kick(c, statusEditor, "editor mismatch")
		} else if c.schema < r.schema {
			r.kick(c, statusTooOld, "schema too old")
		}
	}
}

func (r *room) push(c *conn, it ctlItem) {
	if c.dead || c.closing {
		return
	}
	if len(c.ctl) >= ctlQueueMax {
		r.kick(c, statusOverloaded, "connection too slow")
		return
	}
	c.ctl = append(c.ctl, it)
	c.signal()
}

// pushEvent queues an EVENT frame outside the ordered queue.
func (r *room) pushEvent(c *conn, frame []byte) {
	if c.dead || c.closing {
		return
	}
	if len(c.events) >= eventQueueMax {
		r.kick(c, statusOverloaded, "connection too slow")
		return
	}
	c.events = append(c.events, frame)
	c.signal()
}

// pushStored keeps only the newest STORED frame of a connection. An older one tells nothing more.
func (r *room) pushStored(c *conn, frame []byte) {
	if c.dead || c.closing {
		return
	}
	c.storedFrame = frame
	c.signal()
}

// pushPong queues a PONG outside the ordered queue. A full queue drops the
// oldest nonce, so a ping flood cannot close the connection.
func (r *room) pushPong(c *conn, nonce uint64) {
	if c.dead || c.closing {
		return
	}
	if len(c.pongs) >= pongQueueMax {
		c.pongs = append(c.pongs[:0], c.pongs[1:]...)
	}
	c.pongs = append(c.pongs, nonce)
	c.signal()
}

// pushSynced queues SYNCED after the replay. The connection counts as synced
// from this point, because the ROLE and SNAPSHOT_REQUEST frames queue behind SYNCED.
func (r *room) pushSynced(c *conn) {
	c.synced = true
	head := r.log.head()
	r.push(c, ctlItem{kind: kindSynced, frame: encodeSynced(head), gated: true, after: head})
}

// syncViews tells each connection about a change of gen or state.
func (r *room) syncViews() {
	for _, c := range r.order {
		if !c.welcomed || c.closing || (c.toldGen == r.gen && c.toldState == r.state) {
			continue
		}
		c.dropStale()
		if c.toldGen != r.gen {
			// An ACK of the old gen must not follow the RESET of the new gen.
			c.ackDirty = false
		}
		c.toldGen, c.toldState = r.gen, r.state
		c.synced = false
		c.awReady = false
		clear(c.awPending)
		if r.state == stateLive {
			r.loadAwareness(c)
			if c != r.skipReset {
				r.push(c, ctlItem{kind: kindReset, frame: encodeReset(r.gen, r.epoch, r.state)})
			}
			c.cursor = 0
			c.deliver = true
			r.pushSynced(c)
		} else {
			c.deliver = false
			r.push(c, ctlItem{kind: kindReset, frame: encodeReset(r.gen, r.epoch, r.state)})
		}
		c.signal()
	}
	r.electSyncer()
}

func (r *room) setSyncer(n *conn) {
	old := r.syncer
	r.syncer = n
	if old != nil && old != n {
		r.push(old, ctlItem{kind: kindOther, frame: encodeRole(false)})
	}
	if n != nil && n != old {
		r.push(n, ctlItem{kind: kindOther, frame: encodeRole(true)})
	}
}

func (r *room) electSyncer() {
	if r.state != stateLive || r.syncer != nil {
		return
	}
	for _, c := range r.order {
		if c.canWrite && c.synced && !c.closing {
			r.setSyncer(c)
			break
		}
	}
	r.maybeSnapshot()
}

func (r *room) violation(c *conn) websocket.StatusCode {
	c.violations++
	if c.violations >= r.rl.cfg.MaxViolations {
		return statusForbidden
	}
	return 0
}

// update handles an UPDATE frame whose seq and size the caller already checked.
func (r *room) update(c *conn, f *updateFrame) websocket.StatusCode {
	r.mu.Lock()
	defer r.mu.Unlock()
	if c.dead {
		return 0
	}
	if !c.canWrite {
		return r.violation(c)
	}
	if f.gen != r.gen {
		return 0
	}
	if r.state != stateLive && (r.state != stateWaiting || r.seeder != c) {
		return r.violation(c)
	}
	cfg := &r.rl.cfg
	if len(f.update) > cfg.MaxFrameBytes || r.log.size()+len(f.update)+entryOverhead > cfg.MaxRoomBytes ||
		len(r.log.entries) >= cfg.MaxEntries {
		return statusTooBig
	}
	r.log.append(c.id, f.update)
	if r.state == stateWaiting {
		r.restartSeedIdle()
	} else {
		r.edited = true
		r.storeExit(c)
	}
	c.ackSeq = f.seq
	c.ackNext = r.log.head()
	c.ackDirty = true
	c.signal()
	for o := range r.conns {
		if o != c && o.deliver {
			o.signal()
		}
	}
	r.maybeSnapshot()
	return 0
}

// storeExit stores the exit candidate when c is the session that pushed it. The UPDATE of another session drops it.
func (r *room) storeExit(c *conn) {
	cand := r.exit
	if cand == nil {
		return
	}
	r.exit = nil
	if cand.session != c.claims.SessionID || !cand.store(cand.pos, r.instance) {
		return
	}
	r.markStored(r.log.head(), cand.session, cand.n)
}

// clientError counts a CLIENT_ERROR frame. It logs the first frame of a connection only.
func (r *room) clientError(c *conn, f *clientErrorFrame) {
	r.clientErrors.Add(1)
	c.clientErrors++
	if c.clientErrors == 1 {
		r.rl.log.Warn("client reported an update error", "file", r.id, "code", f.code, "index", f.index)
	}
}

func (r *room) dropAwarenessLocked(c *conn) {
	var removals []awarenessEntry
	now := r.rl.now()
	for id := range c.ids {
		if b := r.aw[id]; b != nil {
			removals = append(removals, awarenessEntry{id: id, clock: b.clock + 1})
			delete(r.aw, id)
			r.reserve(id, c.claims.UserID, now)
		}
	}
	if len(removals) > 0 {
		r.fanAwareness(c, removals)
	}
}

func (r *room) releaseRolesLocked(c *conn) {
	if r.seeder == c && r.state == stateWaiting {
		r.seederLost()
	}
	if r.syncer == c {
		r.syncer = nil
		if r.snap.open && r.snap.conn == c {
			r.closeSnapshot()
		}
		r.electSyncer()
	}
}
