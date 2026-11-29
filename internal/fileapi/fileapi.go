// Package fileapi implements the frontend-facing REST API: GET and PUT
// /api/file. Every request authenticates with the session JWT.
package fileapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/session"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

// ErrReloading is the error of RoomStore.PutDocument for a file whose history
// the store dropped and whose room is not yet reseeded. The bytes come from the
// old history, so the handler answers 409.
var ErrReloading = errors.New("fileapi: the room reloads")

// DocumentMeta carries bookkeeping about a stored document. UserID names the
// posting session, so internal/room's save loop can prefer that
// session's token without RoomStore carrying the token itself.
type DocumentMeta struct {
	UpdatedAt time.Time
	UserID    string
	// FileID is the file id of the posting session. When it is not empty, the store refuses a WOPISrc
	// that is not the WOPISrc of the room of the file, with ErrWOPISrcMismatch.
	FileID string
	// Epoch is the epoch query parameter of the PUT. It is empty without an epoch guard.
	Epoch string
	// Pos is the log position that the document covers, after the clamp of the relay.
	Pos uint64
	// Instance is the instance of the relay room that took the push.
	Instance string
	// Full is true when no local update of the page waited for an ACK at the start of the push.
	Full bool
}

// RoomStore holds the last posted document per WOPISrc. The key is the
// full WOPISrc, not the bare file id: two WOPI hosts can hand out the
// same file id, and the id alone would mix their documents. Production
// wires internal/room's Manager here, which also runs the WOPI save
// loop.
type RoomStore interface {
	PutDocument(wopiSrc string, data []byte, meta DocumentMeta) error
	GetDocument(wopiSrc string) ([]byte, bool)
}

// GetFileer is the subset of wopiclient.Client the Handler calls to
// fall back to the WOPI host when RoomStore holds no document for a file.
// The variadic maxExpectedSize keeps the interface stable for callers
// without the hint; when given, it is sent as X-WOPI-MaxExpectedSize.
type GetFileer interface {
	GetFile(ctx context.Context, src, token string, maxExpectedSize ...int64) (io.ReadCloser, string, error)
}

// Observer receives the claims from every authenticated file API
// request. internal/room's Manager implements it to keep its per-room
// token registry current. It stays separate from RoomStore so a plain
// document store needs no Observe method; the Handler treats a nil
// Observer as "nothing to notify".
type Observer interface {
	Observe(claims session.Claims)
}

// Admission is the answer of an Admitter to a session.
type Admission uint8

const (
	// Admitted marks a session that the room accepts.
	Admitted Admission = iota
	// RefusedWOPISrc marks a session whose WOPISrc is not the WOPISrc of the room of its file.
	RefusedWOPISrc
	// RefusedEditor marks a session whose editor is not the editor of the room of its file.
	RefusedEditor
)

// Admitter is an Observer that refuses a session whose editor is not the editor of the
// room of its file. The Handler answers such a session with 409 and the code
// editor-mismatch, on each route, before the session changes the room. It answers a
// session with another WOPISrc with 401.
type Admitter interface {
	Observer
	Admit(claims session.Claims) Admission
}

// ConflictStore reports and resolves a room's conflict state.
// internal/room's Manager implements it. With a nil ConflictStore, GET
// /api/file/conflict always answers {"inConflict": false} and resolve
// is a no-op 204.
type ConflictStore interface {
	// ConflictState returns whether the room is in conflict, whether its save is stalled, and the reason.
	// The reason is empty when the room is neither in conflict nor stalled. The three values come from one
	// state: the caller must not read them one by one, because the state can change between two reads. A
	// stalled save is distinct from a conflict: it can come from a host or network fault rather than an
	// outside edit.
	ConflictState(wopiSrc string) (inConflict, saveStalled bool, reason string)
	ResolveConflict(wopiSrc string, overwrite bool) error
}

// HostLoadFunc receives the version that the WOPI host reported when GET
// /api/file loaded the file from the host, not from the room store. version is
// empty when the host sends none.
type HostLoadFunc func(claims session.Claims, version string)

// RetainedLoadFunc receives the claims of a writer whose GET /api/file loaded the
// retained document of the room, not the file from the host.
type RetainedLoadFunc func(claims session.Claims)

// Option configures optional Handler behavior.
type Option func(*Handler)

// WithUploadCaps sets the caps of the uploads in flight for one room and for the process.
func WithUploadCaps(perRoom, perProcess int) Option {
	return func(h *Handler) { h.uploadRoomCap, h.uploadTotalCap = perRoom, perProcess }
}

// WithLargeUploadCaps sets the caps of the uploads of a body above the image limit, for one room and for the process.
func WithLargeUploadCaps(perRoom, perProcess int) Option {
	return func(h *Handler) { h.largeRoomCap, h.largeTotalCap = perRoom, perProcess }
}

// WithLargeSlotWait sets the longest time that an upload of a large body waits for a free slot of its room before it gets 429.
// The default is 45 s. A value of zero or less keeps the default.
func WithLargeSlotWait(limit time.Duration) Option {
	return func(h *Handler) {
		if limit > 0 {
			h.largeWait = limit
		}
	}
}

// WithLargeWaiterCaps sets the caps of the large uploads that wait for a slot, for one room and for the process.
func WithLargeWaiterCaps(perRoom, perProcess int) Option {
	return func(h *Handler) { h.waitRoomCap, h.waitTotalCap = perRoom, perProcess }
}

// WithDrainCaps sets the caps of the early answers that read and drop the rest of their body, for one room and for the process.
func WithDrainCaps(perRoom, perProcess int) Option {
	return func(h *Handler) { h.drainRoomCap, h.drainTotalCap = perRoom, perProcess }
}

// WithDrainIdle sets the longest time that a drain waits for the next bytes of a body. The default is 5 s.
func WithDrainIdle(d time.Duration) Option {
	return func(h *Handler) {
		if d > 0 {
			h.drainIdle = d
		}
	}
}

// WithLargeUploadPacing sets the time that a large body has at the start and after each chunk, and the
// size of a chunk in bytes. The default is 60 s and 4 MiB.
func WithLargeUploadPacing(step time.Duration, chunk int) Option {
	return func(h *Handler) { h.largeStep, h.largeChunk = step, chunk }
}

// WithObserver sets the Observer the Handler notifies on every
// authenticated request.
func WithObserver(o Observer) Option {
	return func(h *Handler) { h.observer = o }
}

// WithHostLoad sets the function that GET /api/file calls after a load from the host.
func WithHostLoad(f HostLoadFunc) Option {
	return func(h *Handler) { h.hostLoad = f }
}

// WithRetainedLoad sets the function that GET /api/file calls after a load of the retained document.
func WithRetainedLoad(f RetainedLoadFunc) Option {
	return func(h *Handler) { h.retainedLoad = f }
}

// WithConflictStore sets the store behind the conflict endpoints.
func WithConflictStore(cs ConflictStore) Option {
	return func(h *Handler) { h.conflicts = cs }
}

// WithOwnershipCheck sets the function authenticate uses to reject a
// request for a file this replica does not own (internal/peers). A nil
// check treats every replica as the owner of every file.
func WithOwnershipCheck(isOwner func(fileID string) bool) Option {
	return func(h *Handler) { h.isOwner = isOwner }
}

// GuardResult is the answer of an EpochGuard.
type GuardResult int

// Values of GuardResult.
const (
	// GuardRan means that fn ran: the room is live, it has the epoch, and its history holds an edit.
	GuardRan GuardResult = iota
	// GuardStale means that the room is not live or has another epoch. fn did not run.
	GuardStale
	// GuardOlder means that the room is live, has the epoch, and holds an edit, but the stored file
	// covers a higher log position than the push. fn did not run.
	GuardOlder
	// GuardUnedited means that the room is live and has the epoch, but nobody edited the
	// document after the seed. fn did not run.
	GuardUnedited
)

// PushRequest is the data of one PUT that the guard needs.
type PushRequest struct {
	Epoch string
	// Pos is the log position that the document covers.
	Pos uint64
	// Session is the jti of the token and N is the push counter of the page.
	Session string
	N       uint64
	// Exit marks the push at page close. Later stores the same document at a later time, and it shares no state with the request.
	Exit  bool
	Later StoreFunc
}

// StoreFunc stores the document of a push. The guard calls it with the clamped position and the
// room instance. It returns true when it stored the document.
type StoreFunc func(pos uint64, instance string) bool

// EpochGuard runs fn only when the relay room of fileID is live, has the epoch of
// the request, holds an edit, and has no stored file above the position. fn returns
// true when it stored the document. The room cannot change its epoch while fn runs,
// so the check and the store are one step. For an exit push with no edit in the
// room, the guard can keep Later and call it after the next edit of the session.
type EpochGuard func(fileID string, req PushRequest, fn StoreFunc) GuardResult

// WithEpochGuard makes PUT /api/file require an "epoch" query parameter of 32
// lower-case hexadecimal characters, a "pos" query parameter (the log position
// that the document covers, a decimal integer), and an "n" query parameter (the
// push counter of the page, a decimal integer), and store the document through
// guard. The optional parameter "exit=1" marks the push at page close. The optional parameter
// "full=1" tells that no local update of the page waited for an ACK at the start of the push.
// A PUT with an absent or malformed epoch, pos, or n, or with another exit or full value, gets 400. A PUT for a room that is not
// live, or that has another epoch, gets 409: the bytes come from an old Yjs
// history and must not reach the host. A PUT for a room with no edit gets 202
// and the store keeps nothing: a file that nobody changed keeps its bytes on
// the host. A PUT whose pos is below the pos of the stored file gets 200 and the
// store keeps nothing: a newer file is stored already. A PUT that the room store refuses with ErrReloading gets 409 too.
// GET /api/file does not use the guard.
func WithEpochGuard(guard EpochGuard) Option {
	return func(h *Handler) { h.epochGuard = guard }
}

// Handler serves the file REST API.
type Handler struct {
	sessions         *session.Manager
	client           GetFileer
	store            RoomStore
	maxDocumentBytes int64
	observer         Observer
	conflicts        ConflictStore
	isOwner          func(fileID string) bool
	epochGuard       EpochGuard
	hostLoad         HostLoadFunc
	retainedLoad     RetainedLoadFunc
	docs             DocsCodec
	assetStores      AssetStores
	refusals         refusalCache
	uploads          uploadSlots
	uploadRoomCap    int
	uploadTotalCap   int
	largeUploads     uploadSlots
	largeRoomCap     int
	largeTotalCap    int
	largeWaiters     uploadSlots
	largeWait        time.Duration
	waitRoomCap      int
	waitTotalCap     int
	drains           uploadSlots
	drainRoomCap     int
	drainTotalCap    int
	drainIdle        time.Duration
	largeStep        time.Duration
	largeChunk       int
	uploadCtx        context.Context
	cancelUploads    context.CancelFunc
}

// New builds a file API Handler. sessions verifies the bearer JWT;
// client fetches the document from the WOPI host on a store miss; store
// holds the last document posted per file; maxDocumentBytes caps a body
// (cfg.MaxDocumentBytes).
func New(sessions *session.Manager, client GetFileer, store RoomStore, maxDocumentBytes int64, opts ...Option) *Handler {
	h := &Handler{
		sessions: sessions, client: client, store: store, maxDocumentBytes: maxDocumentBytes,
		uploadRoomCap: maxUploadsPerRoom, uploadTotalCap: maxUploadsPerProcess,
		largeRoomCap: maxLargeUploadsPerRoom, largeTotalCap: maxLargeUploadsPerProcess,
		largeWait: largeSlotWait, waitRoomCap: maxLargeWaitersPerRoom, waitTotalCap: maxLargeWaitersPerProcess,
		drainRoomCap: maxDrainsPerRoom, drainTotalCap: maxDrainsPerProcess, drainIdle: drainIdle,
		largeStep: largeUploadStep, largeChunk: largeUploadChunk,
	}
	h.uploadCtx, h.cancelUploads = context.WithCancel(context.Background())
	for _, opt := range opts {
		opt(h)
	}
	return h
}

// RegisterRoutes wires the file API routes onto mux, each wrapped
// with wrap (internal/peers' Cluster.Middleware in production).
func (h *Handler) RegisterRoutes(mux *http.ServeMux, wrap func(http.Handler) http.Handler) {
	mux.Handle("GET /api/file", wrap(http.HandlerFunc(h.handleGetFile)))
	mux.Handle("PUT /api/file", wrap(http.HandlerFunc(h.handlePutFile)))
	mux.Handle("GET /api/file/conflict", wrap(http.HandlerFunc(h.handleGetConflict)))
	mux.Handle("POST /api/file/conflict/resolve", wrap(http.HandlerFunc(h.handleResolveConflict)))
	mux.Handle("POST /api/assets", h.withUploadDeadline(wrap(http.HandlerFunc(h.handlePostAsset))))
	mux.Handle("GET /api/assets/{id}", wrap(http.HandlerFunc(h.handleGetAsset)))
}

// handleGetFile serves the last document RoomStore holds, or, on a store
// miss, a live WOPI GetFile.
func (h *Handler) handleGetFile(w http.ResponseWriter, r *http.Request) {
	claims, err := h.authenticate(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}

	if data, ok := h.store.GetDocument(claims.WOPISrc); ok {
		if h.retainedLoad != nil && claims.CanWrite {
			h.retainedLoad(claims)
		}
		writeFileBytes(w, data)
		return
	}

	if h.isDocs(claims) {
		h.serveDocsFromHost(w, r, claims)
		return
	}

	rc, version, err := h.client.GetFile(r.Context(), claims.WOPISrc, claims.AccessToken, h.maxDocumentBytes)
	if err != nil {
		writeWOPIError(w, err)
		return
	}
	defer rc.Close()

	// Read one byte past the limit, so a body that lands exactly on it
	// is distinguishable from one that exceeds it.
	data, err := io.ReadAll(io.LimitReader(rc, h.maxDocumentBytes+1))
	if err != nil {
		slog.Error("fileapi: read GetFile body", "error", err)
		http.Error(w, "upstream WOPI host error", http.StatusBadGateway)
		return
	}
	if int64(len(data)) > h.maxDocumentBytes {
		http.Error(w, "upstream document exceeds the configured size limit", http.StatusBadGateway)
		return
	}
	if h.hostLoad != nil && claims.CanWrite {
		h.hostLoad(claims, version)
	}
	writeFileBytes(w, data)
}

// handlePutFile stores the posted document into RoomStore. It does not
// call WOPI PutFile: internal/room runs the save loop.
func (h *Handler) handlePutFile(w http.ResponseWriter, r *http.Request) {
	claims, err := h.authenticate(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	if !claims.CanWrite {
		http.Error(w, "read-only session cannot save", http.StatusForbidden)
		return
	}

	var p pushParams
	if h.epochGuard != nil {
		var ok bool
		if p, ok = parsePushParams(w, r); !ok {
			return
		}
	}

	// Read one byte past the limit, so a body that lands exactly on it
	// is distinguishable from one that exceeds it.
	data, err := io.ReadAll(io.LimitReader(r.Body, h.maxDocumentBytes+1))
	if err != nil {
		http.Error(w, "read request body", http.StatusBadRequest)
		return
	}
	if int64(len(data)) > h.maxDocumentBytes {
		http.Error(w, "document exceeds the configured size limit", http.StatusRequestEntityTooLarge)
		return
	}

	if h.isDocs(claims) && !h.checkDocsPut(w, claims, data) {
		return
	}

	meta := DocumentMeta{UpdatedAt: time.Now(), UserID: claims.UserID, FileID: claims.FileID, Epoch: p.epoch, Full: p.full}
	done, putErr := h.putGuarded(w, claims, data, meta, p)
	if done {
		return
	}
	if errors.Is(putErr, ErrReloading) {
		http.Error(w, "the room reloads", http.StatusConflict)
		return
	}
	if errors.Is(putErr, ErrWOPISrcMismatch) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if err := putErr; err != nil {
		slog.Error("fileapi: store document", "error", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

type pushParams struct {
	epoch      string
	pos, n     uint64
	exit, full bool
}

// parsePushParams reads the query of a push. It returns false after it wrote the error response.
func parsePushParams(w http.ResponseWriter, r *http.Request) (p pushParams, ok bool) {
	var err error
	p.epoch = r.URL.Query().Get("epoch")
	if !validEpoch(p.epoch) {
		http.Error(w, "epoch query parameter must be 32 lower-case hexadecimal characters", http.StatusBadRequest)
		return p, false
	}
	p.pos, err = strconv.ParseUint(r.URL.Query().Get("pos"), 10, 64)
	if err != nil || p.pos > maxPos {
		http.Error(w, "pos query parameter must be a decimal integer below 2^53", http.StatusBadRequest)
		return p, false
	}
	p.n, err = strconv.ParseUint(r.URL.Query().Get("n"), 10, 64)
	if err != nil || p.n > maxPos {
		http.Error(w, "n query parameter must be a decimal integer below 2^53", http.StatusBadRequest)
		return p, false
	}
	if p.exit, ok = parseFlag(w, r, "exit"); !ok {
		return p, false
	}
	if p.full, ok = parseFlag(w, r, "full"); !ok {
		return p, false
	}
	return p, true
}

func parseFlag(w http.ResponseWriter, r *http.Request, name string) (set, ok bool) {
	switch r.URL.Query().Get(name) {
	case "":
		return false, true
	case "1":
		return true, true
	}
	http.Error(w, name+" query parameter must be absent or 1", http.StatusBadRequest)
	return false, false
}

// checkDocsPut returns false after it wrote the error response.
func (h *Handler) checkDocsPut(w http.ResponseWriter, claims session.Claims, data []byte) bool {
	if err := h.docs.CheckDocument(data); err != nil {
		writeDocsLoadError(w, err)
		return false
	}
	// The assets of the store count, referenced or not: a simple bound that the save can always meet.
	if store := h.assetStores.AssetStore(claims); store != nil && int64(len(data))+store.Bytes() > h.docs.HostLimit() {
		writeCode(w, http.StatusRequestEntityTooLarge, "file-too-large", "the document and the assets exceed the size limit of the file")
		return false
	}
	return true
}

// putGuarded stores the document. The first result tells that it wrote the response.
func (h *Handler) putGuarded(w http.ResponseWriter, claims session.Claims, data []byte, meta DocumentMeta, p pushParams) (done bool, putErr error) {
	store := func(pos uint64, instance string) bool {
		m := meta
		m.Pos, m.Instance = pos, instance
		putErr = h.store.PutDocument(claims.WOPISrc, data, m)
		return putErr == nil
	}
	later := func(pos uint64, instance string) bool {
		m := meta
		m.Pos, m.Instance = pos, instance
		return h.store.PutDocument(claims.WOPISrc, data, m) == nil
	}
	if h.epochGuard == nil {
		store(0, "")
		return false, putErr
	}
	switch h.epochGuard(claims.FileID, PushRequest{
		Epoch: p.epoch, Pos: p.pos, Session: claims.ID, N: p.n, Exit: p.exit, Later: later,
	}, store) {
	case GuardStale:
		http.Error(w, "the room has another epoch or is not live", http.StatusConflict)
		return true, putErr
	case GuardOlder:
		w.WriteHeader(http.StatusOK)
		return true, putErr
	case GuardUnedited:
		w.WriteHeader(http.StatusAccepted)
		return true, putErr
	}
	return false, putErr
}

// maxPos is the largest log position: the wire format holds integers below 2^53.
const maxPos = 1<<53 - 1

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

// conflictStateResponse is the wire shape of GET /api/file/conflict
// and of the payload of the conflict-state relay event.
type conflictStateResponse struct {
	InConflict  bool   `json:"inConflict"`
	SaveStalled bool   `json:"saveStalled"`
	Reason      string `json:"reason"`
}

// handleGetConflict answers whether the caller's room is currently paused
// on a detected conflict, and whether its save loop is stalled.
func (h *Handler) handleGetConflict(w http.ResponseWriter, r *http.Request) {
	claims, err := h.authenticate(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}

	var state conflictStateResponse
	if h.conflicts != nil {
		state.InConflict, state.SaveStalled, state.Reason = h.conflicts.ConflictState(claims.WOPISrc)
	}
	writeJSONValue(w, state)
}

// resolveConflictRequest is the POST /api/file/conflict/resolve body.
type resolveConflictRequest struct {
	Overwrite bool `json:"overwrite"`
}

// handleResolveConflict resolves the room's conflict: overwrite=true
// forces the retained document to the WOPI host; overwrite=false drops it
// so the next GET proxies fresh host content. Only a writer may
// resolve: a read-only session that chose the reload branch would take
// the overwrite option away from every writer.
func (h *Handler) handleResolveConflict(w http.ResponseWriter, r *http.Request) {
	claims, err := h.authenticate(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	if !claims.CanWrite {
		http.Error(w, "read-only session cannot resolve a conflict", http.StatusForbidden)
		return
	}

	var body resolveConflictRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		http.Error(w, "malformed request body", http.StatusBadRequest)
		return
	}

	if h.conflicts != nil {
		if err := h.conflicts.ResolveConflict(claims.WOPISrc, body.Overwrite); err != nil {
			slog.Error("fileapi: resolve conflict", "error", err)
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
	}

	w.WriteHeader(http.StatusNoContent)
}

// errWrongReplica marks a request whose verified token names a file
// this replica does not own; the untrusted "room" hint routed it here.
// Callers answer 421, not 401, so the client retries against the
// re-resolved owner.
var errWrongReplica = errors.New("fileapi: this replica does not own the requested file")

// authenticate reads and verifies the bearer session JWT, checks
// ownership, then notifies the Observer. The ownership check must run
// before Observe: Observe registers the token into the room manager,
// and a non-owner replica would create a second, orphaned room. It
// never logs or echoes back the raw header value.
func (h *Handler) authenticate(r *http.Request) (session.Claims, error) {
	const prefix = "Bearer "
	authHeader := r.Header.Get("Authorization")
	if !strings.HasPrefix(authHeader, prefix) {
		return session.Claims{}, errors.New("fileapi: missing bearer token")
	}
	claims, err := h.sessions.Verify(strings.TrimPrefix(authHeader, prefix))
	if err != nil {
		return session.Claims{}, err
	}
	if h.isOwner != nil && !h.isOwner(claims.FileID) {
		return session.Claims{}, errWrongReplica
	}
	if c, ok := h.observer.(SrcChecker); ok && !c.AllowsWOPISrc(claims) {
		return session.Claims{}, ErrWOPISrcMismatch
	}
	if h.observer != nil {
		if a, ok := h.observer.(Admitter); ok {
			switch a.Admit(claims) {
			case RefusedWOPISrc:
				return session.Claims{}, ErrWOPISrcMismatch
			case RefusedEditor:
				return session.Claims{}, errEditorMismatch
			}
		} else {
			h.observer.Observe(claims)
		}
	}
	return claims, nil
}

// SrcChecker is an Observer that refuses a session whose WOPISrc is not the WOPISrc of the room of
// its file. The Handler answers such a session with 401, before the session changes the room.
type SrcChecker interface {
	AllowsWOPISrc(claims session.Claims) bool
}

// ErrWOPISrcMismatch marks a session whose WOPISrc is not the WOPISrc of the room of its file.
var ErrWOPISrcMismatch = errors.New("fileapi: the WOPISrc of the session is not the WOPISrc of the room of its file")

// errEditorMismatch marks a session whose editor is not the editor of the room of its file.
var errEditorMismatch = errors.New("fileapi: the editor of the session is not the editor of the room")

// writeAuthError answers an authenticate failure: 421 for a
// wrong-replica rejection, which clients treat as transient and retry,
// 409 with the code editor-mismatch for a session with another editor than
// the room, and 401 for anything else.
func writeAuthError(w http.ResponseWriter, err error) {
	if errors.Is(err, errEditorMismatch) {
		writeCode(w, http.StatusConflict, "editor-mismatch", "the file is open with another editor")
		return
	}
	if errors.Is(err, errWrongReplica) {
		http.Error(w, "wrong replica", http.StatusMisdirectedRequest)
		return
	}
	http.Error(w, "unauthorized", http.StatusUnauthorized)
}

// writeWOPIError maps a GetFile failure to a response status.
func writeWOPIError(w http.ResponseWriter, err error) {
	if _, ok := errors.AsType[wopiclient.ErrTokenRejected](err); ok {
		http.Error(w, "the WOPI access token was rejected", http.StatusForbidden)
		return
	}
	if _, ok := errors.AsType[wopiclient.ErrNotFound](err); ok {
		http.Error(w, "file not found", http.StatusNotFound)
		return
	}
	slog.Error("fileapi: WOPI GetFile failed", "error", err)
	http.Error(w, "upstream WOPI host error", http.StatusBadGateway)
}

func writeFileBytes(w http.ResponseWriter, data []byte) {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func writeJSON(w http.ResponseWriter, data []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func writeJSONValue(w http.ResponseWriter, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		slog.Error("fileapi: marshal JSON response", "error", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, data)
}
