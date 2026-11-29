// Package room implements the room orchestrator: the per-file save loop
// and the WOPI lock lifecycle. One Manager tracks every open room, keyed
// by WOPISrc (fileapi.RoomStore's key, not the bare file id: see
// fileapi.RoomStore's doc comment). It implements fileapi.RoomStore and
// fileapi.Observer, and it structurally satisfies relay.RoomEvents
// (OnJoin/OnLeave) without importing the relay package.
package room

import (
	"container/list"
	"context"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/hostadapter"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

const (
	// idleFlushInterval is the "no new PutDocument" quiet window that
	// triggers a save even before the ServerSaveInterval throttle would
	// next allow one. It is a service-internal constant, not a WOPI host
	// fact, so it lives here rather than in internal/hostadapter.
	idleFlushInterval = 30 * time.Second

	// initialBackoff and maxBackoff bound the retry schedule after every
	// tracked token fails a save.
	initialBackoff = 1 * time.Second
	maxBackoff     = 5 * time.Minute

	// closeGrace is how long a room lingers, still locked, after its
	// last relay member leaves, so a quick reconnect (a page refresh)
	// does not force a needless unlock and re-lock cycle.
	closeGrace = 10 * time.Second

	// tokenExpiryWarnWindow is how far ahead of a token's expiry the TTL
	// watch fires its warning.
	tokenExpiryWarnWindow = 10 * time.Minute

	// failedTokenTTL is how long a token stays skipped on the save
	// ladder after ErrTokenRejected or ErrNoWriteAccess, before the loop
	// tries it again: long enough that a save pass does not immediately
	// retry a token that just failed, short enough that a one-off
	// rejection does not blacklist it forever.
	failedTokenTTL = 2 * time.Minute

	// saveStalledWindow is how long a room may sit dirty with every save
	// attempt failing before notifyState reports saveStalled.
	saveStalledWindow = 60 * time.Second

	// checkFileInfoTimeout bounds the CheckFileInfo call before a save, so that a slow
	// host leaves most of the budget of the pass (callTimeout) to Lock and PutFile.
	checkFileInfoTimeout = 10 * time.Second

	// gcIdleTimeout is how long a room may sit with nothing live, dirty,
	// or already closing about it before the background loop drops it
	// outright: the safety net for a room that never gets a clean
	// OnLeave (a crashed tab, or one only ever touched over REST, never
	// through the relay), so performClose's own grace-period path never
	// runs for it.
	gcIdleTimeout = 15 * time.Minute

	// stuckConflictLogInterval throttles the operator-visibility log for
	// a conflicted room that stays dirty with no live users: its
	// unsaved document is retained, never discarded, but an operator should
	// still hear about it periodically rather than never.
	stuckConflictLogInterval = time.Hour

	// evaluateWorkerCount bounds how many rooms the background loop (and
	// Shutdown's flush) evaluates concurrently: enough that one slow
	// room's WOPI calls cannot starve every other
	// room's refresh and save schedule, bounded so a large fleet of rooms
	// cannot open unbounded concurrent connections to the WOPI host.
	evaluateWorkerCount = 4

	// callTimeout bounds one WOPI network call the background loop
	// makes, so a stuck host call cannot wedge the loop forever.
	callTimeout = 30 * time.Second

	// defaultPollInterval is the background loop's wake-up cadence when
	// no event (Observe, PutDocument, OnJoin/OnLeave) already woke it. It
	// only needs to be finer than the shortest schedule that has no
	// event to trigger it (the close grace, 10s); the event-driven wake
	// channel handles everything else promptly.
	defaultPollInterval = 2 * time.Second
)

// Reasons of the conflict-state event and of GET /api/file/conflict. The reason is empty when the
// room is neither in conflict nor stalled.
const (
	ReasonHostChanged   = "host-changed"
	ReasonForeignLock   = "foreign-lock"
	ReasonNoWriteAccess = "no-write-access"
	ReasonAccessLost    = "access-lost"
	ReasonTooLarge      = "too-large"
	ReasonHostError     = "host-error"
)

// Packer reads and builds the host file of a room whose editor has a format with
// assets. The editor docs has one: the room keeps document.json and the host file is
// an archive.
type Packer interface {
	// Pack builds the host file from the document and the asset store of the room. missing holds
	// the identifiers that the document names and the store lacks.
	Pack(document []byte, assets *docsfile.Store) (archive []byte, missing []string, err error)
	// Unpack reads a host file. The room uses it to fill an asset store that is not loaded.
	Unpack(host []byte) (document []byte, assets []docsfile.Asset, err error)
	// HostLimit is the largest size of the host file.
	HostLimit() int64
}

// Config carries the Manager's size caps.
type Config struct {
	// MaxDocumentBytes re-enforces fileapi's own PUT size cap on the
	// document PutDocument stores. fileapi already rejects an oversize body
	// before it reaches PutDocument; this is defense in depth for a second
	// RoomStore caller that skipped that check, not the primary guard.
	MaxDocumentBytes int64
}

// Option configures optional Manager behavior.
type Option func(*Manager)

// WithOnTokenExpiring sets the hook the TTL watch calls, once per token,
// when the best case for that user's token drops under
// tokenExpiryWarnWindow. The client warn/disconnect emit plugs in
// through this hook. fn must return promptly: the background loop calls
// it directly.
func WithOnTokenExpiring(fn func(fileID, userID string)) Option {
	return func(m *Manager) { m.onTokenExpiring = fn }
}

// WithOnConflictChange sets the hook the Manager calls whenever a room's
// client-facing state changes: inConflict on a conflict transition (a foreign lock or a version
// drift entering or clearing), and saveStalled once a dirty room has
// failed every save attempt for at least saveStalledWindow, or
// immediately, once a save pass finds that no token can write, that the access is lost, or that the host
// file is too large. reason tells why (see Reason*). It fires only on an actual change to one of the three values, so a caller
// wiring this straight to a relay broadcast (internal/app's job) never
// pushes a redundant event. fn must return promptly: the caller calls it
// directly, off m.mu but still on the background loop's own goroutine
// (or, for the resolve side, the calling fileapi request's goroutine).
func WithOnConflictChange(fn func(fileID string, inConflict, saveStalled bool, reason string)) Option {
	return func(m *Manager) { m.onConflictChange = fn }
}

// WithOnReloadRequired sets the hook ResolveConflict calls on its reload
// branch (overwrite=false): every client in the room, not just the one
// that resolved it, must reload to pick up the host's current content,
// since the room's retained document is dropped and every other tab's own
// final-flush-on-unload would otherwise repost it.
// fn must return promptly: ResolveConflict calls it directly.
func WithOnReloadRequired(fn func(fileID string)) Option {
	return func(m *Manager) { m.onReloadRequired = fn }
}

// SavedVersion describes a document that a successful PutFile wrote to the host.
type SavedVersion struct {
	// Version is the X-WOPI-ItemVersion of the PutFile answer.
	Version string
	// Epoch, Instance, and Pos come from the push that gave the document.
	Epoch    string
	Instance string
	Pos      uint64
}

// WithOnHostSaved sets the hook that the Manager calls after a successful PutFile, only when the saved
// document came from a push with full set (see fileapi.DocumentMeta). The relay announces the host version
// here. The Manager calls fn off m.mu, from the goroutine of the save, so fn must return promptly.
func WithOnHostSaved(fn func(fileID string, s SavedVersion)) Option {
	return func(m *Manager) { m.onHostSaved = fn }
}

// WithOnRoomDeleted sets the hook the Manager calls after it deletes the state
// of a file, at the end of the final save and unlock or at the idle GC. The
// relay drops its empty room of that file here. fn must return promptly: the
// background loop calls it directly, off m.mu.
func WithOnRoomDeleted(fn func(fileID string)) Option {
	return func(m *Manager) { m.onRoomDeleted = fn }
}

// WithPacker sets the Packer of the rooms whose session has the editor name editor.
// Each such room gets an asset store, and it packs its host file at each save.
func WithPacker(editor string, p Packer) Option {
	return func(m *Manager) {
		if m.packers == nil {
			m.packers = map[string]Packer{}
		}
		m.packers[editor] = p
	}
}

// WithPollInterval overrides the background loop's wake-up cadence.
// Production leaves it at the default; a test that runs Start/Shutdown
// end to end (rather than driving evaluation directly) can shorten it.
func WithPollInterval(d time.Duration) Option {
	return func(m *Manager) {
		if d > 0 {
			m.pollInterval = d
		}
	}
}

// Timings overrides the save schedule. A zero field keeps the default. Production leaves it unset:
// the fake host mode of the browser tests shortens it, so that a test waits for the host in
// milliseconds and not in minutes.
type Timings struct {
	// SaveInterval is the throttle between two saves of one room (default hostadapter.ServerSaveInterval).
	SaveInterval time.Duration
	// IdleFlush is the quiet window that triggers a save before SaveInterval ends (default 30 s).
	IdleFlush time.Duration
	// CloseGrace is the time that a room waits after its last member leaves before the final save (default 10 s).
	CloseGrace time.Duration
	// LockRefresh is the time between two refreshes of the lock (default hostadapter.LockRefreshInterval).
	LockRefresh time.Duration
	// StalledWindow is the time of failed saves after which the room reports a stalled save (default 60 s).
	StalledWindow time.Duration
}

// WithTimings overrides the save schedule of the Manager.
func WithTimings(t Timings) Option {
	return func(m *Manager) {
		if t.SaveInterval > 0 {
			m.timings.SaveInterval = t.SaveInterval
		}
		if t.IdleFlush > 0 {
			m.timings.IdleFlush = t.IdleFlush
		}
		if t.CloseGrace > 0 {
			m.timings.CloseGrace = t.CloseGrace
		}
		if t.LockRefresh > 0 {
			m.timings.LockRefresh = t.LockRefresh
		}
		if t.StalledWindow > 0 {
			m.timings.StalledWindow = t.StalledWindow
		}
	}
}

// Manager owns every open room's state and drives its save and lock
// lifecycle. Build one with NewManager; call Start to run its background
// loop, and Shutdown to flush every dirty room and stop.
type Manager struct {
	client Client
	cfg    Config
	clock  Clock

	onTokenExpiring  func(fileID, userID string)
	onConflictChange func(fileID string, inConflict, saveStalled bool, reason string)
	onReloadRequired func(fileID string)
	onRoomDeleted    func(fileID string)
	onHostSaved      func(fileID string, s SavedVersion)
	pollInterval     time.Duration
	checkTimeout     time.Duration
	timings          Timings
	packers          map[string]Packer

	mu       sync.Mutex
	rooms    map[string]*roomState // WOPISrc -> state
	byFileID map[string]*roomState // fileID -> state, for relay's fileID-keyed hooks
	// saves and saveOrder hold the last save record of each file, the oldest first. See restore.go.
	saves     map[string]*list.Element
	saveOrder *list.List

	// notifyMu serializes notifyState's compute-then-call-the-hook
	// sequence across every concurrent caller, so two racing callers
	// cannot deliver their onConflictChange broadcasts out of order. It
	// stays off m.mu, since the hook call reaches into
	// the relay and must not run while m.mu is held.
	notifyMu sync.Mutex

	wakeCh   chan struct{}
	stopCh   chan struct{}
	stopOnce sync.Once
	wg       sync.WaitGroup
}

// NewManager builds a Manager. client performs every WOPI call; cfg holds
// the size caps; clock is the time source every schedule reads (pass
// SystemClock in production).
func NewManager(client Client, cfg Config, clock Clock, opts ...Option) *Manager {
	m := &Manager{
		client:       client,
		cfg:          cfg,
		clock:        clock,
		pollInterval: defaultPollInterval,
		checkTimeout: checkFileInfoTimeout,
		timings: Timings{
			SaveInterval: hostadapter.ServerSaveInterval, IdleFlush: idleFlushInterval, CloseGrace: closeGrace,
			LockRefresh: hostadapter.LockRefreshInterval, StalledWindow: saveStalledWindow,
		},
		rooms:    make(map[string]*roomState),
		byFileID: make(map[string]*roomState),
		wakeCh:   make(chan struct{}, 1),
		stopCh:   make(chan struct{}),
	}
	for _, opt := range opts {
		opt(m)
	}
	return m
}

// wake schedules an out-of-cycle background pass without blocking the
// caller: the channel is buffered by one, and a pass that is already
// pending (or already running) coalesces with the new request.
func (m *Manager) wake() {
	select {
	case m.wakeCh <- struct{}{}:
	default:
	}
}

// Start runs the background loop on its own goroutine. It is safe to
// call at most once per Manager.
func (m *Manager) Start() {
	m.wg.Add(1)
	go m.loop()
}

func (m *Manager) loop() {
	defer m.wg.Done()
	ticker := time.NewTicker(m.pollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-m.stopCh:
			return
		case <-m.wakeCh:
			m.evaluateAll()
		case <-ticker.C:
			m.evaluateAll()
		}
	}
}

// Shutdown stops the background loop, so that no new pass starts, and flushes every dirty room to the
// WOPI host at once, bounded by ctx. It does not wait for a pass that runs: a long save of one room
// must not take the time of the others. It ignores the normal save throttle and backoff schedule:
// shutdown gets one direct attempt per dirty room, not a wait for its turn.
func (m *Manager) Shutdown(ctx context.Context) error {
	m.stopOnce.Do(func() { close(m.stopCh) })
	return m.flushAll(ctx)
}

// flushAll makes one best-effort save attempt for every dirty, non-conflicted room, in parallel
// with a bounded number of saves at the same time. A room whose pass or save is in flight is
// waited for, inside ctx, and saved again when it is still dirty after it. The wait holds no
// worker slot, so a room that hangs does not stop the others.
func (m *Manager) flushAll(ctx context.Context) error {
	m.mu.Lock()
	rooms := make([]*roomState, 0, len(m.rooms))
	for _, rs := range m.rooms {
		if rs.dirty && !rs.conflict && !rs.handedOff {
			rooms = append(rooms, rs)
		}
	}
	m.mu.Unlock()

	var incomplete atomic.Bool
	sem := make(chan struct{}, evaluateWorkerCount)
	var wg sync.WaitGroup
	for _, rs := range rooms {
		wg.Add(1)
		go func(rs *roomState) {
			defer wg.Done()
			if !m.waitInFlight(ctx, rs) {
				incomplete.Store(true)
				return
			}
			defer m.exitInFlight(rs)

			m.mu.Lock()
			dirty := rs.dirty && !rs.conflict && !rs.handedOff
			m.mu.Unlock()
			if !dirty {
				return
			}
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				incomplete.Store(true)
				return
			}
			defer func() { <-sem }()

			m.performSave(ctx, rs, m.clock.Now())

			m.mu.Lock()
			stillDirty := rs.dirty
			m.mu.Unlock()
			if stillDirty {
				incomplete.Store(true)
			}
		}(rs)
	}
	wg.Wait()
	if incomplete.Load() {
		return errShutdownFlushIncomplete
	}
	return nil
}

// waitInFlight claims the inFlight guard of rs, and waits for the holder while ctx lives. It reports
// whether it holds the guard.
func (m *Manager) waitInFlight(ctx context.Context, rs *roomState) bool {
	for !m.tryEnterInFlight(rs) {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(handOffPoll):
		}
	}
	return true
}

// evaluateAll runs one background pass over every room, across a bounded
// worker pool: production calls it from loop(); tests call it directly,
// after advancing a fake Clock, to drive the schedule deterministically.
// A room already mid-evaluation (or mid a Shutdown flush) is skipped for
// this pass rather than queued, so a slow WOPI call for one room cannot
// pile up duplicate concurrent attempts for it.
func (m *Manager) evaluateAll() {
	m.mu.Lock()
	rooms := make([]*roomState, 0, len(m.rooms))
	for _, rs := range m.rooms {
		rooms = append(rooms, rs)
	}
	m.mu.Unlock()

	sem := make(chan struct{}, evaluateWorkerCount)
	var wg sync.WaitGroup
	for _, rs := range rooms {
		select {
		case <-m.stopCh:
			wg.Wait()
			return
		default:
		}
		if !m.tryEnterInFlight(rs) {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(rs *roomState) {
			defer wg.Done()
			defer func() { <-sem }()
			defer m.exitInFlight(rs)
			m.evaluateRoom(rs)
		}(rs)
	}
	wg.Wait()
}

// tryEnterInFlight claims rs's inFlight guard, reporting false when
// another goroutine already holds it.
func (m *Manager) tryEnterInFlight(rs *roomState) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if rs.inFlight {
		return false
	}
	rs.inFlight = true
	return true
}

func (m *Manager) exitInFlight(rs *roomState) {
	m.mu.Lock()
	rs.inFlight = false
	m.mu.Unlock()
}

// roomLocked finds or creates the room for wopiSrc, and, when fileID is
// known, records it (both on the room and in the fileID index the
// relay's OnJoin/OnLeave hooks resolve through) and (re)derives the
// room's WOPI lock value from it.
//
// A wopiSrc that differs from the WOPISrc of the room of its fileID only by
// one final "/" aliases onto that same *roomState, as the host can spell the
// same file both ways: m.byFileID is a plain map, so a second room would
// silently steal the fileID index entry out from under the first, leaving
// that first room permanently unreachable from OnJoin/OnLeave. Any other
// wopiSrc for that fileID gets nil: a room has one WOPISrc, and a session of
// another WOPISrc must neither join the room nor send its token to that URL.
// The caller must hold m.mu.
func (m *Manager) roomLocked(wopiSrc, fileID string) *roomState {
	rs, ok := m.rooms[wopiSrc]
	if !ok {
		if fileID != "" {
			if existing, aliasOK := m.byFileID[fileID]; aliasOK {
				if !sameWOPISrc(existing.wopiSrc, wopiSrc) {
					return nil
				}
				rs = existing
			}
		}
		if rs == nil {
			rs = &roomState{
				wopiSrc:      wopiSrc,
				wopiSrcs:     make(map[string]struct{}),
				tokens:       make(map[string]*tokenInfo),
				failedTokens: make(map[string]time.Time),
			}
		}
		rs.wopiSrcs[wopiSrc] = struct{}{}
		m.rooms[wopiSrc] = rs
	}
	if fileID != "" {
		rs.fileID = fileID
		rs.lockValue = lockValueFor(fileID)
		m.byFileID[fileID] = rs
	}
	return rs
}

func sameWOPISrc(a, b string) bool {
	return strings.TrimSuffix(a, "/") == strings.TrimSuffix(b, "/")
}

// AllowsWOPISrc reports whether the WOPISrc of claims may join the room of its file: it can when the
// file has no room yet, or when it is the WOPISrc of the room, up to one final "/". It changes nothing.
func (m *Manager) AllowsWOPISrc(claims session.Claims) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs, ok := m.byFileID[claims.FileID]
	return !ok || sameWOPISrc(rs.wopiSrc, claims.WOPISrc)
}

// admitLocked fixes the editor of rs at its first session and reports whether editor is the
// editor of rs. The first session also gives rs the Packer and the asset store of its editor.
// The caller must hold m.mu.
func (m *Manager) admitLocked(rs *roomState, editor string) bool {
	if editor == "" {
		// A token of an older version has no editor. It can only be a session of a file with no assets,
		// so a room with a Packer refuses it, and it never fixes the editor of a room.
		return !rs.editorSet || rs.packer == nil
	}
	if rs.editorSet {
		return rs.editor == editor
	}
	rs.editor, rs.editorSet = editor, true
	if p, ok := m.packers[editor]; ok {
		rs.packer = p
		rs.assets = docsfile.NewStore()
	}
	return true
}

// AssetStore returns the asset store of the room of claims, or nil when the editor
// of the room has no Packer or the session has another editor. The store lives as long as the room.
func (m *Manager) AssetStore(claims session.Claims) *docsfile.Store {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs := m.roomLocked(claims.WOPISrc, claims.FileID)
	if rs == nil || !m.admitLocked(rs, claims.Editor) {
		return nil
	}
	return rs.assets
}

// PutDocument implements fileapi.RoomStore. It stores the posted document,
// marks the room dirty, and wakes the background loop; the actual host
// save happens asynchronously, throttled by saveDueLocked's schedule.
func (m *Manager) PutDocument(wopiSrc string, data []byte, meta fileapi.DocumentMeta) error {
	if m.cfg.MaxDocumentBytes > 0 && int64(len(data)) > m.cfg.MaxDocumentBytes {
		return errDocumentTooLarge
	}
	// An empty document stays non-nil: nil means that nobody pushed a document.
	cp := append([]byte{}, data...)
	now := m.clock.Now()

	m.mu.Lock()
	rs := m.roomLocked(wopiSrc, meta.FileID)
	if rs == nil {
		m.mu.Unlock()
		return fileapi.ErrWOPISrcMismatch
	}
	if rs.reloading {
		m.mu.Unlock()
		return ErrReloading
	}
	rs.document = cp
	rs.documentEpoch = meta.Epoch
	rs.documentInstance, rs.documentPos, rs.documentFull = meta.Instance, meta.Pos, meta.Full
	rs.dirty = true
	rs.documentSeq++
	rs.lastPutDocumentAt = now
	if meta.UserID != "" {
		rs.lastWriterUserID = meta.UserID
	}
	m.mu.Unlock()

	m.wake()
	return nil
}

// AssetAdded implements fileapi.AssetNotifier. A save that ran before an upload wrote an archive without that
// image (a restored room has lost its assets until the pages send them again). A new asset therefore makes a room
// with a pushed document dirty, so that the next save writes the archive with the image.
func (m *Manager) AssetAdded(claims session.Claims) {
	m.mu.Lock()
	rs, ok := m.rooms[claims.WOPISrc]
	if !ok {
		rs = m.byFileID[claims.FileID]
	}
	if rs == nil || rs.document == nil || rs.reloading {
		m.mu.Unlock()
		return
	}
	rs.dirty = true
	rs.documentSeq++
	m.mu.Unlock()
	m.wake()
}

// NoteHostLoad records version as the base version of the room for epoch: the
// seeder of that epoch loaded the file from the host at that version. A later
// call replaces the base, so each epoch has its own. An empty version removes
// the base: a host with no version keeps the old behaviour.
func (m *Manager) NoteHostLoad(wopiSrc, epoch, version string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs, ok := m.rooms[wopiSrc]
	if !ok {
		return
	}
	rs.baseVersion, rs.baseEpoch, rs.baseSet = version, epoch, version != ""
}

// NoteRetainedLoad moves the base version of the room to epoch: the seeder of
// that epoch loaded the retained document, not the host file, so the document
// still rests on the host version that the base names. It returns the host
// version that the file has: the base version, or the version of the last save.
// It returns an empty string when the room knows none, or when the version is stale
// (a conflict, or a "keep" resolve that no save followed).
func (m *Manager) NoteRetainedLoad(wopiSrc, epoch string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs, ok := m.rooms[wopiSrc]
	if !ok {
		return ""
	}
	if rs.baseSet {
		rs.baseEpoch = epoch
	}
	switch {
	case rs.conflict || rs.keep.active:
		return ""
	case rs.baseSet:
		return rs.baseVersion
	case rs.haveVersion:
		return rs.expectedVersion
	}
	return ""
}

// DocumentInfo describes the retained document of a file.
type DocumentInfo struct {
	// Epoch, Instance, and Pos come from the push that gave the document.
	Epoch    string
	Instance string
	Pos      uint64
	// Dirty is true when the host file lacks the document.
	Dirty bool
	// Conflict is true while the room waits for the resolution of a conflict.
	Conflict bool
	// Reloading is true while the room refuses each document, after a reload.
	Reloading bool
}

// Document returns the description of the retained document for wopiSrc. It returns false when the
// Manager holds no document for the file.
func (m *Manager) Document(wopiSrc string) (DocumentInfo, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs, ok := m.rooms[wopiSrc]
	if !ok || rs.document == nil {
		return DocumentInfo{}, false
	}
	return DocumentInfo{
		Epoch: rs.documentEpoch, Instance: rs.documentInstance, Pos: rs.documentPos,
		Dirty: rs.dirty, Conflict: rs.conflict, Reloading: rs.reloading,
	}, true
}

// GetDocument implements fileapi.RoomStore. It returns false both for a
// WOPISrc the Manager has never seen and for one whose retained document was
// dropped by ResolveConflict's reload branch, so the caller falls back to
// a live WOPI GetFile either way.
func (m *Manager) GetDocument(wopiSrc string) ([]byte, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()

	rs, ok := m.rooms[wopiSrc]
	if !ok || rs.document == nil {
		return nil, false
	}
	return append([]byte(nil), rs.document...), true
}

// Observe implements fileapi.Observer. fileapi calls it on every
// authenticated file API request, so the Manager's token registry
// stays current with every session it could pick a save token from. A
// newly observed user in an already-established room schedules a
// version check: the next background pass compares the host's live
// Version against the last one this Manager posted, to catch a change
// made outside this service's own lock. It makes no network call
// itself: a writable session with no lock yet only flips state here;
// evaluateRoom's own
// lockDue check (save.go) is what actually acquires the lock, on the
// background loop's own goroutine, once wake() below runs a pass.
func (m *Manager) Observe(claims session.Claims) {
	m.Admit(claims)
}

// Admit is Observe that tells if the session may join the room of its file, and why not.
// The first session of a room fixes its editor. A session with another WOPISrc or another
// editor changes nothing in the room: its token is not registered. The room takes a new
// editor only after it is deleted.
func (m *Manager) Admit(claims session.Claims) fileapi.Admission {
	m.mu.Lock()
	rs := m.roomLocked(claims.WOPISrc, claims.FileID)
	if rs == nil {
		m.mu.Unlock()
		return fileapi.RefusedWOPISrc
	}
	if !m.admitLocked(rs, claims.Editor) {
		m.mu.Unlock()
		return fileapi.RefusedEditor
	}
	_, existed := rs.tokens[claims.UserID]
	rs.tokens[claims.UserID] = &tokenInfo{
		token:     claims.AccessToken,
		expiresAt: claims.ExpiresAt,
		canWrite:  claims.CanWrite,
	}
	now := m.clock.Now()
	m.pruneTokensLocked(rs, now)
	if !existed && rs.haveVersion && !rs.conflict {
		rs.pendingVersionCheck = true
	}
	m.mu.Unlock()

	m.wake()
	return fileapi.Admitted
}

// OnJoin structurally implements relay.RoomEvents. The relay calls it
// synchronously, while it holds the lock of the room, so the calls for one
// room keep the order of the joins and the leaves. It must stay fast: it only updates
// counters and wakes the background loop, taking only its own mu,
// never calling back into the relay.
func (m *Manager) OnJoin(fileID, userID string, _ bool) {
	m.mu.Lock()
	rs, ok := m.byFileID[fileID]
	if !ok {
		m.mu.Unlock()
		// No prior Observe has told the Manager this file's WOPISrc, so
		// there is no room to attach a join to yet. In the real launch
		// flow the editor's first GET /api/file (which calls Observe)
		// happens before it opens the relay socket, so this is expected
		// only for a socket that connects unusually early; it self-heals
		// on that client's first REST call.
		slog.Debug("room: OnJoin for a file with no known WOPISrc yet", "fileID", fileID, "userID", userID)
		return
	}
	rs.liveUserCount++
	// A rejoin during the close grace cancels the pending close: the
	// room stays locked and open instead of unlocking and immediately
	// needing to re-lock.
	rs.closing = false
	m.mu.Unlock()

	m.wake()
}

// OnLeave structurally implements relay.RoomEvents. See OnJoin's doc
// comment on why it must stay fast and call back into nothing.
func (m *Manager) OnLeave(fileID, _ string, roomEmpty bool) {
	m.mu.Lock()
	rs, ok := m.byFileID[fileID]
	if !ok {
		m.mu.Unlock()
		return
	}
	if rs.liveUserCount > 0 {
		rs.liveUserCount--
	}
	if roomEmpty {
		rs.closing = true
		rs.closeAt = m.clock.Now().Add(m.timings.CloseGrace)
	}
	m.mu.Unlock()

	m.wake()
}

// DiscardDocument drops the retained document of a file, clears its dirty flag
// and the reloading flag, as the end of a reload. The application calls it when
// the reseed starts, and when no reseed can start. It does memory work only and
// never calls out.
func (m *Manager) DiscardDocument(fileID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if rs, ok := m.byFileID[fileID]; ok {
		rs.document = nil
		rs.dirty = false
		rs.reloading = false
		rs.resetAssets()
	}
}

// endReload clears the reloading flag of the reload with number seq. It is the
// safety net for a hook that returns, or panics, before it calls DiscardDocument.
func (m *Manager) endReload(rs *roomState, seq uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if rs.reloadSeq == seq {
		rs.reloading = false
	}
}

// ConflictState returns inConflict, saveStalled, and the reason of the room of wopiSrc, read under one
// lock: the three values always belong to one state. The conflict-state event uses the same derivation.
func (m *Manager) ConflictState(wopiSrc string) (inConflict, saveStalled bool, reason string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs, ok := m.rooms[wopiSrc]
	if !ok {
		return false, false, ""
	}
	return m.stateLocked(rs, m.clock.Now())
}

// stateLocked derives the client-facing state of rs. The caller must hold m.mu.
func (m *Manager) stateLocked(rs *roomState, now time.Time) (inConflict, saveStalled bool, reason string) {
	return rs.conflict, m.saveStalledLocked(rs, now), m.reasonLocked(rs, now)
}

// Conflict reports whether wopiSrc's room is paused on a detected
// conflict.
func (m *Manager) Conflict(wopiSrc string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs, ok := m.rooms[wopiSrc]
	return ok && rs.conflict
}

// SaveStalled reports whether wopiSrc's room has sat dirty with every save
// attempt failing for at least saveStalledWindow, or has failed for a reason
// that does not pass (no write access, access lost, host file too large). It
// shares notifyState's derivation, so fileapi's GET /api/file/conflict poll
// answers in the same shape as the payload of the conflict-state relay event.
func (m *Manager) SaveStalled(wopiSrc string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs, ok := m.rooms[wopiSrc]
	if !ok {
		return false
	}
	return m.saveStalledLocked(rs, m.clock.Now())
}

// ConflictReason returns the reason that notifyState reports for wopiSrc's room.
func (m *Manager) ConflictReason(wopiSrc string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs, ok := m.rooms[wopiSrc]
	if !ok {
		return ""
	}
	return m.reasonLocked(rs, m.clock.Now())
}

// ResolveConflict clears wopiSrc's conflict state. overwrite=true forces
// the retained document to the WOPI host on the next background pass, ignoring
// the normal throttle, with the room's own lock; when a foreign lock is
// still on record, that next pass uses UnlockAndRelock against it. The "keep" decision is bound to what
// the user saw: the check before the save passes only for the host version of the conflict (or, for a
// conflict with no version, for the first version that a check reads), and a lock call takes over only
// the foreign lock that the conflict recorded. Another version or lock is a new conflict. A save that
// succeeds ends the decision.
// overwrite=false drops the retained document instead, so the next GetDocument
// proxies fresh content from the WOPI host, and every client in the room is
// told to reload. Either branch resumes the save and refresh loop. It is a
// no-op, returning nil, for a wopiSrc with no tracked conflict (including
// one the Manager has never seen).
func (m *Manager) ResolveConflict(wopiSrc string, overwrite bool) error {
	m.mu.Lock()
	rs, ok := m.rooms[wopiSrc]
	if !ok || !rs.conflict {
		m.mu.Unlock()
		return nil
	}

	rs.conflict = false
	if rs.assetsConflict {
		if overwrite && rs.assets != nil {
			// The host file gives no assets: the save writes the document with the assets that the store holds.
			rs.assets.Merge(nil)
		}
		rs.assetsConflict = false
	}
	// The user accepted the drift of the host file (keep), or drops the document (reload).
	if rs.baseDrift || !overwrite {
		rs.baseSet = false
	}
	rs.baseDrift = false
	rs.lockBackoff = 0
	rs.nextLockAttemptAt = time.Time{}
	foreignLock := rs.conflictForeignLock
	rs.conflictForeignLock = ""
	seenVersion, versionSeen := rs.conflictVersion, rs.conflictVersionSet
	rs.conflictVersion, rs.conflictVersionSet = "", false
	if overwrite {
		resolveOverwriteLocked(rs, foreignLock, seenVersion, versionSeen)
	} else {
		m.resolveReloadLocked(rs, foreignLock)
	}
	fileID := rs.fileID
	reloadHook := m.onReloadRequired
	reloadSeq := rs.reloadSeq
	endsReload := !overwrite && rs.reloading
	m.mu.Unlock()

	if endsReload {
		defer m.endReload(rs, reloadSeq)
	}
	m.notifyState(rs)
	if !overwrite && reloadHook != nil {
		reloadHook(fileID)
	}

	m.wake()
	return nil
}

// resolveOverwriteLocked sets the state for a "keep" decision. The caller must hold m.mu.
func resolveOverwriteLocked(rs *roomState, foreignLock, seenVersion string, versionSeen bool) {
	// With no document there is nothing to write: a save would put an empty file on the host.
	rs.dirty = rs.document != nil
	rs.backoff = 0
	rs.nextRetryAt = time.Time{}
	rs.lastSaveAttemptAt = time.Time{} // bypass the throttle: save now
	rs.keep = keepDecision{active: rs.dirty, version: seenVersion, pinned: versionSeen, lock: foreignLock}
	if foreignLock != "" {
		rs.forceUnlockValue = foreignLock
	}
}

// resolveReloadLocked sets the state for a "reload" decision. The caller must hold m.mu.
func (m *Manager) resolveReloadLocked(rs *roomState, foreignLock string) {
	rs.document = nil
	rs.dirty = false
	rs.haveVersion = false
	rs.resetAssets()
	if m.onReloadRequired != nil && rs.fileID != "" {
		rs.reloading = true
		rs.reloadSeq++
	}
	if foreignLock != "" {
		// Reload means the host's current content wins and this room
		// resumes ownership: without this, the foreign lock stays
		// live at the host, so the next background pass 409s on it
		// again and the conflict banner re-arms seconds after the
		// user clicked Reload. The eager lockDue re-acquisition
		// (evaluateRoom, save.go) runs ensureLocked, whose
		// forceUnlockValue branch takes it over the same way the
		// overwrite branch above already does.
		rs.forceUnlockValue = foreignLock
	}
}

// enterConflict marks rs as being in a foreign-lock or version-drift
// conflict. foreignLock, when non-empty, records the value a
// PutFile/LOCK/REFRESH_LOCK 409 reported; dropLock reports whether the
// caller's own WOPI lock is now known stale. A new conflict ends a "keep" decision.
func (m *Manager) enterConflict(rs *roomState, foreignLock string, dropLock bool) {
	m.enterConflictSeen(rs, foreignLock, dropLock, "", false)
}

// enterConflictSeen is enterConflict for a conflict that a version comparison found: version is the
// host version that it saw, and a later "keep" covers only that version. The first entry of a conflict
// records the version; a later entry into the same conflict keeps the version that the user saw.
func (m *Manager) enterConflictSeen(rs *roomState, foreignLock string, dropLock bool, version string, versionSeen bool) {
	m.mu.Lock()
	if versionSeen && !rs.conflict {
		rs.conflictVersion, rs.conflictVersionSet = version, true
	}
	rs.conflict = true
	rs.keep = keepDecision{}
	if foreignLock != "" {
		rs.conflictForeignLock = foreignLock
	}
	if dropLock {
		rs.haveLock = false
	}
	m.mu.Unlock()

	m.notifyState(rs)
}

// notifyState pushes onConflictChange whenever rs's client-facing state
// (inConflict, saveStalled) actually changed since the last call: a
// conflict entering or clearing, or a dirty room crossing
// saveStalledWindow of consecutive save failures. It dedups against
// rs.lastReportedConflict/lastReportedSaveStalled, so a repeat call
// with unchanged state fires nothing. notifyMu holds the compute step
// and the hook call together, so two concurrent callers cannot
// interleave and deliver their broadcasts out of order.
func (m *Manager) notifyState(rs *roomState) {
	m.notifyMu.Lock()
	defer m.notifyMu.Unlock()

	m.mu.Lock()
	now := m.clock.Now()
	inConflict, saveStalled, reason := m.stateLocked(rs, now)
	changed := inConflict != rs.lastReportedConflict || saveStalled != rs.lastReportedSaveStalled || reason != rs.lastReportedReason
	if changed {
		rs.lastReportedConflict = inConflict
		rs.lastReportedSaveStalled = saveStalled
		rs.lastReportedReason = reason
	}
	fileID := rs.fileID
	hook := m.onConflictChange
	m.mu.Unlock()

	if changed && hook != nil {
		hook(fileID, inConflict, saveStalled, reason)
	}
}

// saveStalledLocked reports whether rs has sat dirty with every save
// attempt failing for at least saveStalledWindow, or, immediately,
// when the last failure cannot pass by itself (no write access, access lost,
// host file too large): the client otherwise has no signal for the full
// window. The caller must hold the owning Manager's mu.
func (m *Manager) saveStalledLocked(rs *roomState, now time.Time) bool {
	windowElapsed := !rs.firstFailedSaveAt.IsZero() && now.Sub(rs.firstFailedSaveAt) >= m.timings.StalledWindow
	return rs.dirty && (permanentReason(rs.failReason) || windowElapsed)
}

// permanentReason tells if a failure with reason does not pass without a user action.
func permanentReason(reason string) bool {
	return reason == ReasonNoWriteAccess || reason == ReasonAccessLost || reason == ReasonTooLarge
}

// reasonLocked returns the reason of the state that notifyState reports: the
// conflict, else the stall, else empty. The caller must hold the owning Manager's mu.
func (m *Manager) reasonLocked(rs *roomState, now time.Time) string {
	switch {
	case rs.conflict && rs.conflictForeignLock != "":
		return ReasonForeignLock
	case rs.conflict:
		return ReasonHostChanged
	case m.saveStalledLocked(rs, now):
		if rs.failReason == "" {
			return ReasonHostError
		}
		return rs.failReason
	}
	return ""
}

// pruneTokensLocked drops every expired token from rs, and, with it,
// every failedTokens entry for a token no longer tracked (a fresh token
// for the same user gets a clean slate on the ladder), plus any
// failedTokens entry whose failedTokenTTL has already elapsed. The
// caller must hold m.mu.
func (m *Manager) pruneTokensLocked(rs *roomState, now time.Time) {
	live := make(map[string]bool, len(rs.tokens))
	for userID, info := range rs.tokens {
		if !now.Before(info.expiresAt) {
			delete(rs.tokens, userID)
			continue
		}
		live[info.token] = true
	}
	for token, failedAt := range rs.failedTokens {
		if !live[token] || now.Sub(failedAt) >= failedTokenTTL {
			delete(rs.failedTokens, token)
		}
	}
}

// roomLiveLocked reports whether rs should keep its lock refreshed while
// a room is live: it has a relay-tracked member, an unexpired fileapi
// session, or unsaved changes. The caller must hold m.mu.
func (m *Manager) roomLiveLocked(rs *roomState, now time.Time) bool {
	if rs.dirty || rs.liveUserCount > 0 {
		return true
	}
	for _, info := range rs.tokens {
		if now.Before(info.expiresAt) {
			return true
		}
	}
	return false
}

// saveDueLocked reports whether rs has a save that should run now: the
// pending backoff retry, the room's very first save, the ServerSaveInterval
// throttle, or the idleFlushInterval quiet window, whichever the current
// state calls for. The caller must hold m.mu.
func (m *Manager) saveDueLocked(rs *roomState, now time.Time) bool {
	if !rs.dirty || rs.conflict {
		return false
	}
	if !rs.nextRetryAt.IsZero() {
		return !now.Before(rs.nextRetryAt)
	}
	if rs.lastSaveAttemptAt.IsZero() {
		return true
	}
	throttleDue := rs.lastSaveAttemptAt.Add(m.timings.SaveInterval)
	idleDue := rs.lastPutDocumentAt.Add(m.timings.IdleFlush)
	due := throttleDue
	if idleDue.Before(due) {
		due = idleDue
	}
	return !now.Before(due)
}

// closeSaveDueLocked reports whether performClose's final flush should run
// now: the last disconnect is exempt from the ServerSaveInterval throttle
// and the idleFlushInterval window, so, unlike saveDueLocked, this drops
// both; a pending backoff wait (rs.nextRetryAt) still paces retries after
// every tracked token failed, the same as it does everywhere else. The
// caller must hold m.mu.
func closeSaveDueLocked(rs *roomState, now time.Time) bool {
	if !rs.dirty || rs.conflict {
		return false
	}
	if !rs.nextRetryAt.IsZero() {
		return !now.Before(rs.nextRetryAt)
	}
	return true
}
