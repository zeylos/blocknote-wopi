// Package relay moves opaque Yjs updates between the browsers of one file.
// It implements the wire protocol of docs/PROTOCOL.md, version 1.
package relay

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

// Claims is what the relay needs from a verified session token.
type Claims struct {
	FileID, UserID, UserName string
	CanWrite                 bool
	ExpiresAt                time.Time
	// SessionID identifies one launch. A JOIN whose SessionID matches a live
	// connection of the room replaces that connection. Empty means no check.
	SessionID string
	// Editor is the editor of the file. When it is not empty, the relay closes
	// a JOIN with another editor with 4409. An empty value sets no limit.
	Editor string
	// Allowed is optional. The relay calls it before it looks for the room, and closes a JOIN
	// for which it returns false with 4403. It must do memory work only.
	Allowed func() bool
	// Accepted is optional. The relay calls it one time, when all other checks of the
	// JOIN pass, before it adds the connection to the room and before RoomEvents.OnJoin.
	// It runs under the lock of the room, so it must do memory work only and must not call
	// the Relay. The lock order is the room lock, then the locks of the function. When it
	// returns AdmitWOPISrc, the relay closes the JOIN with 4403, and for AdmitEditor with 4409.
	// It sends no frame. The relay drops the function after the call, and also when it refuses the JOIN.
	Accepted func() Admission
}

// Admission is the answer of Claims.Accepted.
type Admission uint8

// A refusal names its reason, so that the relay can choose the close code.
const (
	Admit Admission = iota
	AdmitWOPISrc
	AdmitEditor
)

// TokenVerifier checks the raw token of a JOIN frame.
type TokenVerifier interface {
	Verify(raw string) (Claims, error)
}

// RoomEvents receives the membership changes of rooms.
// The relay calls it while it holds the lock of the room, so the calls for
// one room arrive in the order of the joins and the leaves. An implementation
// must not block, must not do I/O, and must not call the Relay.
type RoomEvents interface {
	OnJoin(fileID, userID string, canWrite bool)
	OnLeave(fileID, userID string, roomEmpty bool)
}

type noEvents struct{}

func (noEvents) OnJoin(string, string, bool)  {}
func (noEvents) OnLeave(string, string, bool) {}

// Option changes the optional behavior of a Relay.
type Option func(*Relay)

// WithRoomEvents sets the receiver of the membership events.
func WithRoomEvents(e RoomEvents) Option {
	return func(r *Relay) {
		if e != nil {
			r.events = e
		}
	}
}

// WithOwnershipCheck sets the function that tells if this replica owns a file.
func WithOwnershipCheck(f func(fileID string) bool) Option {
	return func(r *Relay) { r.owns = f }
}

// WithLogger sets the logger. The relay never logs a token or an update.
func WithLogger(l *slog.Logger) Option {
	return func(r *Relay) {
		if l != nil {
			r.log = l
		}
	}
}

// Relay is the WebSocket relay of all rooms of one process.
type Relay struct {
	cfg      Config
	verifier TokenVerifier
	events   RoomEvents
	owns     func(string) bool
	log      *slog.Logger
	// restore and onRestored are set by the options of the restore.
	restore    RestoreCheck
	onRestored func(fileID, epoch, version string)
	hooks      hookLimiter
	// windowFrom is the time of the first request or of the last RestartRestoreWindow in nanoseconds, or zero.
	windowFrom atomic.Int64

	mu      sync.Mutex
	rooms   map[string]*room
	closed  bool
	nconns  int
	closing atomic.Bool
	wg      sync.WaitGroup

	nextConnID atomic.Uint64
	// now is the clock of the client id reservations. Tests replace it.
	now func() time.Time
}

// New creates a Relay. Call Close to stop it. It panics when cfg.Editors is
// empty: a relay with no accepted editor would refuse every client.
func New(cfg Config, verifier TokenVerifier, opts ...Option) *Relay {
	if len(cfg.Editors) == 0 {
		panic("relay: Config.Editors is empty; the application must list the accepted editors")
	}
	r := &Relay{
		now:      time.Now,
		cfg:      cfg.withDefaults(),
		verifier: verifier,
		events:   noEvents{},
		log:      slog.New(slog.DiscardHandler),
		rooms:    make(map[string]*room),
	}
	for _, o := range opts {
		o(r)
	}
	return r
}

// Handler serves the WebSocket upgrade.
func (rl *Relay) Handler() http.Handler {
	return http.HandlerFunc(rl.serve)
}

func (rl *Relay) serve(w http.ResponseWriter, req *http.Request) {
	rl.NoteRequest()
	rl.mu.Lock()
	if rl.closed {
		rl.mu.Unlock()
		http.Error(w, "relay closed", http.StatusServiceUnavailable)
		return
	}
	if rl.nconns >= rl.cfg.MaxConns {
		rl.mu.Unlock()
		w.Header().Set("Retry-After", "5")
		http.Error(w, "too many connections", http.StatusServiceUnavailable)
		return
	}
	rl.nconns++
	rl.wg.Add(1)
	rl.mu.Unlock()
	defer func() {
		rl.mu.Lock()
		rl.nconns--
		rl.mu.Unlock()
		rl.wg.Done()
	}()

	spy := &hijackSpy{ResponseWriter: w}
	ws, err := websocket.Accept(spy, req, &websocket.AcceptOptions{OriginPatterns: rl.cfg.OriginPatterns})
	if err != nil {
		rl.log.Debug("websocket upgrade refused", "error", err)
		return
	}
	ws.SetReadLimit(int64(rl.cfg.MaxJoinBytes))
	c := newConn(rl, ws)
	c.raw = spy.conn
	c.run()
}

// hijackSpy keeps the hijacked connection. The library cannot force a close
// while a close handshake waits for a peer that does not answer.
type hijackSpy struct {
	http.ResponseWriter
	conn net.Conn
}

func (s *hijackSpy) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := s.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("relay: response writer cannot hijack")
	}
	conn, rw, err := hj.Hijack()
	s.conn = conn
	return conn, rw, err
}

// getRoom returns nil when the relay is closed.
func (rl *Relay) getRoom(fileID string) *room {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	if rl.closed {
		return nil
	}
	rm, ok := rl.rooms[fileID]
	if ok {
		rm.mu.Lock()
		dead := rm.dead
		rm.mu.Unlock()
		ok = !dead
	}
	if !ok {
		rm = newRoom(rl, fileID)
		rl.rooms[fileID] = rm
	}
	return rm
}

func (rl *Relay) findRoom(fileID string) *room {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	return rl.rooms[fileID]
}

func (rl *Relay) removeRoom(rm *room) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	if rl.rooms[rm.id] == rm {
		delete(rl.rooms, rm.id)
	}
}

// BroadcastToRoom sends an EVENT frame to every connection of a room.
// The payload must be JSON text. The relay does not read it.
func (rl *Relay) BroadcastToRoom(fileID, name string, payload []byte) {
	if rm := rl.findRoom(fileID); rm != nil {
		rm.broadcast(encodeEvent(name, payload))
	}
}

// Reseed discards the log of a room that is live or in a seed and starts a new
// seed with a new gen.
func (rl *Relay) Reseed(fileID string) {
	rl.ReseedWith(fileID, nil)
}

// ReseedWith is Reseed that also runs fn under the lock of the room, after the
// gen increases and before the new seed starts. fn runs only when a new seed
// starts, and ReseedWith then returns true. When the room does not exist, is
// dead, or has no history (state solo), it returns false and does not run fn.
// fn must do memory work only and must not call the Relay.
func (rl *Relay) ReseedWith(fileID string, fn func()) bool {
	if rm := rl.findRoom(fileID); rm != nil {
		return rm.reseed(fn)
	}
	return false
}

// IfEpoch runs fn under the lock of the room, but only when the room is live
// and its epoch is epoch. It returns false and does not run fn in all other
// cases. A reseed cannot start while fn runs. fn must do memory work only and
// must not call the Relay.
func (rl *Relay) IfEpoch(fileID, epoch string, fn func()) bool {
	rm := rl.findRoom(fileID)
	if rm == nil {
		return false
	}
	return rm.ifEpoch(epoch, fn)
}

// PushResult is the result of IfEdited.
type PushResult int

// Values of PushResult.
const (
	// PushStored means that the room is live, the epoch matches, the history has an edit, and fn ran.
	PushStored PushResult = iota
	// PushOlder means that the room is live, the epoch matches, and the history has an edit, but the
	// position is below the stored position. fn did not run.
	PushOlder
	// PushStale means that the room is not live, or has another epoch. fn did not run.
	PushStale
	// PushUnedited means that the room is live and the epoch matches, but the history holds no
	// UPDATE outside the seed. fn did not run.
	PushUnedited
)

// StoreFunc stores the document of a push. pos is the log position that the document covers, after
// the clamp to the head, and instance is the instance of the room. It returns true when it stored.
type StoreFunc func(pos uint64, instance string) bool

// Push describes one push request of the file API.
type Push struct {
	// Epoch is the epoch that the pushed document comes from.
	Epoch string
	// Pos is the log position that the pushed file covers.
	Pos uint64
	// Session is the session identifier (jti) of the pusher and N is its push counter.
	Session string
	N       uint64
	// Exit marks the push at page close. Later is its deferred store. It must share no state with the caller.
	Exit  bool
	Later StoreFunc
}

// IfEdited is Push for a caller that has no session and no push counter.
func (rl *Relay) IfEdited(fileID, epoch string, pos uint64, fn StoreFunc) PushResult {
	return rl.Push(fileID, Push{Epoch: epoch, Pos: pos}, fn)
}

// Push is IfEpoch with the rule "no edit, no write": fn runs only when the
// history of the room holds at least one accepted UPDATE that is not part of the
// seed. fn runs only when the position is not below the stored position, and
// not equal to it for an older push of the same session. When fn returns true,
// the position becomes the stored position and the room sends STORED to all its
// connections. A reseed cannot start while fn runs. fn must do memory work only
// and must not call the Relay. The room calls fn with the clamped position and its instance.
//
// When an exit push finds no edit, the room keeps Later as the exit candidate.
// The next edit of the same session stores it, with the position of the push.
// See docs/PROTOCOL.md section 10.
func (rl *Relay) Push(fileID string, p Push, fn StoreFunc) PushResult {
	rm := rl.findRoom(fileID)
	if rm == nil {
		return PushStale
	}
	return rm.ifEdited(p.Epoch, p, fn)
}

// DropRoom removes a room that has no connection. It returns false when the
// room does not exist or when a connection is still present.
func (rl *Relay) DropRoom(fileID string) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	rm := rl.rooms[fileID]
	if rm == nil || !rm.retire() {
		return false
	}
	delete(rl.rooms, fileID)
	return true
}

// NoteRequest starts the restore window at the first call. The application calls it for each request that
// reaches its HTTP server: a page can reach the process some seconds after the process start. Later calls
// change nothing.
func (rl *Relay) NoteRequest() {
	if rl.windowFrom.Load() == 0 {
		rl.windowFrom.CompareAndSwap(0, rl.now().UnixNano())
	}
}

// RestartRestoreWindow makes the restore window count from now. A replica calls it when the peer set
// changes: it can become the owner of files with no epoch, and the pages of these files must have the
// time to restore before one page seeds from the file.
func (rl *Relay) RestartRestoreWindow() {
	rl.windowFrom.Store(rl.now().UnixNano())
}

// windowStart is the time from which the restore window counts. Before the first request it is now.
func (rl *Relay) windowStart() time.Time {
	if from := rl.windowFrom.Load(); from != 0 {
		return time.Unix(0, from)
	}
	return rl.now()
}

// RoomIDs returns the file ids of the rooms that the relay holds.
func (rl *Relay) RoomIDs() []string {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	ids := make([]string, 0, len(rl.rooms))
	for id := range rl.rooms {
		ids = append(ids, id)
	}
	return ids
}

// DiscardRoom removes the room of a file at once, also when connections are still present. It is for a
// room whose connections the caller closed with CloseRoomAfterQueue: a connection that is still in the
// dead room only ends its own close, and its leave sends no RoomEvents call.
func (rl *Relay) DiscardRoom(fileID string) {
	rl.mu.Lock()
	rm := rl.rooms[fileID]
	delete(rl.rooms, fileID)
	rl.mu.Unlock()
	if rm == nil {
		return
	}
	rm.mu.Lock()
	defer rm.mu.Unlock()
	rm.dead = true
	rm.discarded = true
	rm.emptySeq++
	rm.stopTimers()
}

// CloseRoom closes every connection of one room with the given code.
func (rl *Relay) CloseRoom(fileID string, code int) {
	if rm := rl.findRoom(fileID); rm != nil {
		rm.closeAll(websocket.StatusCode(code), "room closed")
	}
}

// CloseRoomAfterQueue closes every connection of one room with the code, after the ordered items
// that are in the queue of the connection. It returns when each connection has started to close.
// A connection that does not drain within Config.CloseGrace closes anyway.
func (rl *Relay) CloseRoomAfterQueue(fileID string, code int, why string) {
	if rm := rl.findRoom(fileID); rm != nil {
		rl.waitClosing(rm.queueCloseAll(websocket.StatusCode(code), why))
	}
}

// CloseAllAfterQueue is CloseRoomAfterQueue for every room. The relay refuses a new JOIN from this
// call on. It does not stop the relay: Close does that.
func (rl *Relay) CloseAllAfterQueue(code int, why string) {
	rl.closing.Store(true)
	rl.mu.Lock()
	rooms := make([]*room, 0, len(rl.rooms))
	for _, rm := range rl.rooms {
		rooms = append(rooms, rm)
	}
	rl.mu.Unlock()
	var conns []*conn
	for _, rm := range rooms {
		conns = append(conns, rm.queueCloseAll(websocket.StatusCode(code), why)...)
	}
	rl.waitClosing(conns)
}

// waitClosing waits until each connection started its close. The time limit of the queued
// close bounds the wait.
func (rl *Relay) waitClosing(conns []*conn) {
	for _, c := range conns {
		<-c.done
	}
}

// Close closes every connection with 4410, stops the timers, and waits for the
// connection goroutines. The relay refuses new connections afterwards.
func (rl *Relay) Close() {
	rl.mu.Lock()
	if rl.closed {
		rl.mu.Unlock()
		return
	}
	rl.closed = true
	rl.closing.Store(true)
	rooms := make([]*room, 0, len(rl.rooms))
	for _, rm := range rl.rooms {
		rooms = append(rooms, rm)
	}
	rl.rooms = make(map[string]*room)
	rl.mu.Unlock()
	for _, rm := range rooms {
		rm.stop()
	}
	rl.wg.Wait()
}

// RoomInfo is a view of one room for the HTTP layer and for tests.
type RoomInfo struct {
	Instance     string
	Gen          uint64
	Epoch        string
	State        string
	Head, Floor  uint64
	Entries      int
	Bytes        int
	Editor       string
	Schema       uint64
	SyncerUserID string
	SeederUserID string
	// SeederSessionID is the session identifier (jti) of the seeder.
	SeederSessionID string
	Conns           int
	Writers         int
	Readers         int
	ClientErrors    uint64
	Snapshotting    bool
	// Edited is true when the history holds an UPDATE that is not part of the seed.
	Edited bool
	// Stored is the log position of the stored pushed file in this history.
	Stored uint64
}

// RoomInfo returns the view of a room, or false when the room does not exist.
func (rl *Relay) RoomInfo(fileID string) (RoomInfo, bool) {
	rm := rl.findRoom(fileID)
	if rm == nil {
		return RoomInfo{}, false
	}
	return rm.info(), true
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic("relay: random source failed: " + err.Error())
	}
	return hex.EncodeToString(b)
}

// validEpoch tells whether s has the form that randomHex(16) makes.
func validEpoch(s string) bool {
	if len(s) != 32 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

func validFileID(s string) bool {
	if len(s) < 1 || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}
