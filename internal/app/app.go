// Package app wires the service's components into one HTTP server. It
// exists so cmd/blocknote-wopi/main.go stays a thin process shell.
package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/config"
	"github.com/zeylos/blocknote-wopi/internal/discovery"
	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/fakehost"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/hostadapter"
	"github.com/zeylos/blocknote-wopi/internal/httpserver"
	"github.com/zeylos/blocknote-wopi/internal/launch"
	"github.com/zeylos/blocknote-wopi/internal/peers"
	"github.com/zeylos/blocknote-wopi/internal/proof"
	"github.com/zeylos/blocknote-wopi/internal/relay"
	"github.com/zeylos/blocknote-wopi/internal/room"
	"github.com/zeylos/blocknote-wopi/internal/session"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

// These assertions catch drift between room.Manager and the interfaces
// this package wires it into. They live here, not in internal/room, since
// fileapi would otherwise import room and room would import it back to
// declare the reverse assertion.
var (
	_ fileapi.RoomStore     = (*room.Manager)(nil)
	_ fileapi.Observer      = (*room.Manager)(nil)
	_ fileapi.ConflictStore = (*room.Manager)(nil)
	_ fileapi.AssetStores   = (*room.Manager)(nil)
	_ fileapi.DocsCodec     = (*docsfile.Codec)(nil)
	_ room.Packer           = (*docsfile.Codec)(nil)
	_ relay.RoomEvents      = (*room.Manager)(nil)
)

// peerTransport, when non-nil, overrides the RoundTripper NewServer hands
// to peers.New. Test seam only:
// this package's own two-instance test sets it so a proxied request
// reaches the other replica's mux directly, without a real TCP dial.
var peerTransport http.RoundTripper

// peerResolver, when non-nil, overrides the DNS resolver NewServer hands
// to peers.New. Test seam only: lets a test inject a fake resolver
// instead of dialing DNS for real.
var peerResolver peers.Resolver

// peerExtraOptions are more options that NewServer hands to peers.New. Test seam only: a test sets the
// poll ticks and the poll end signal of one replica with it.
var peerExtraOptions []peers.Option

// wopiHTTPClient, when non-nil, replaces the HTTP client of the WOPI client.
// Test seam only: a test routes the save loop to an in-memory host with it.
var wopiHTTPClient *http.Client

// beforeReseedHook, when non-nil, runs in the reload path after the room
// Manager dropped the document and before the relay reseeds the room. Test seam
// only: it makes the window of a stale PUT reproducible.
var beforeReseedHook func(fileID string)

// newRoomManagerHook, when non-nil, runs on the room.Manager NewServer
// builds. Test seam only: lets a test reach a specific replica's own
// manager directly, since NewServer otherwise exposes it through no
// public API.
var newRoomManagerHook func(*room.Manager)

// Service is the running application: the HTTP server and the parts that Shutdown stops in order.
type Service struct {
	Server  *http.Server
	rooms   *room.Manager
	rel     *relay.Relay
	cluster *peers.Cluster
	handoff *handOff
	// timeout bounds each of the two long phases of Shutdown: the stop of the HTTP server and the flush of the rooms.
	timeout time.Duration
}

// NewServer builds the HTTP server of NewService. Its own Shutdown stops the relay, the
// cluster, and the flush in a goroutine that it does not wait for: a caller that needs the
// flush to end must use NewService and Service.Shutdown.
func NewServer(cfg config.Config, staticFS fs.FS, proofKeys *proof.KeySet) (*http.Server, error) {
	svc, err := NewService(cfg, staticFS, proofKeys)
	if err != nil {
		return nil, err
	}
	svc.Server.RegisterOnShutdown(func() {
		_ = svc.drain(context.Background())
	})
	return svc.Server, nil
}

// NewService builds the full HTTP server: discovery, the launch endpoint,
// and the file REST API, sharing one signed WOPI client: every WOPI call
// goes through the Go server.
func NewService(cfg config.Config, staticFS fs.FS, proofKeys *proof.KeySet) (*Service, error) {
	sessions, err := session.New([]byte(cfg.SessionSecret))
	if err != nil {
		return nil, fmt.Errorf("app: build session manager: %w", err)
	}

	cluster, err := newCluster(cfg)
	if err != nil {
		return nil, err
	}

	fakeMode, fakeHost, allowedOrigins := setupFakeHost(cfg)

	client := wopiclient.New(wopiHTTPClient, timestampedSigner{proofKeys}, hostadapter.NewDrive())
	maxMedia := effectiveMaxMedia(cfg)
	docsCodec := docsfile.NewCodec(cfg.MaxDocsBytes, cfg.MaxDocumentBytes, cfg.MaxImageBytes, cfg.MaxImagePixels).WithMediaLimit(maxMedia)
	slog.Info("app: effective size limits in bytes",
		"maxDocumentBytes", cfg.MaxDocumentBytes, "maxDocsBytes", cfg.MaxDocsBytes, "assetBudget", docsCodec.AssetBudget(),
		"maxImageBytes", cfg.MaxImageBytes, "maxImagePixels", cfg.MaxImagePixels, "maxMediaBytes", maxMedia)
	launchHandler := launch.New(client, sessions, staticFS, allowedOrigins, launch.WithTestHooks(fakeMode.enabled),
		launch.WithImageLimits(cfg.MaxImageBytes, cfg.MaxImagePixels), launch.WithMediaLimits(maxMedia, docsCodec.AssetBudget()),
		fakeFilesDir(fakeMode))

	// The room Manager keeps the last posted document per room and owns
	// the WOPI save loop and the WOPI lock lifecycle. It is both fileapi's
	// RoomStore/ConflictStore and its Observer (the token registry), and
	// it is the relay's RoomEvents, so the same value wires into every call
	// site below.
	//
	// The notifier is allocated before rooms and gets its relay after it,
	// both before rooms.Start(): rooms needs the notifier, and the relay
	// needs rooms. The hooks of rooms run only after Start, so they never
	// read notify.rel before this function assigns it.
	notify := &relayNotifier{}
	roomOpts := roomOptions(notify, docsCodec)
	if fakeMode.enabled {
		roomOpts = append(roomOpts, fakeRoomOptions()...)
	}
	rooms := room.NewManager(client, room.Config{MaxDocumentBytes: cfg.MaxDocumentBytes}, room.SystemClock, roomOpts...)
	if newRoomManagerHook != nil {
		newRoomManagerHook(rooms)
	}

	notify.discard = rooms.DiscardDocument

	relayCfg := buildRelayConfig(cfg, fakeMode.enabled)
	rel := relay.New(relayCfg, sessionVerifier{sessions: sessions, owns: cluster.IsSelf, observer: rooms},
		relay.WithRoomEvents(rooms), relay.WithOwnershipCheck(cluster.IsSelf), relay.WithLogger(slog.Default()),
		relay.WithRestoreCheck(restoreCheck(sessions, rooms)), relay.WithOnRestored(rooms.NoteRestore))
	notify.rel = rel

	files := fileapi.New(sessions, client, rooms, cfg.MaxDocumentBytes,
		fileapi.WithObserver(rooms), fileapi.WithConflictStore(rooms), fileapi.WithOwnershipCheck(cluster.IsSelf),
		fileapi.WithDocs(docsCodec, rooms), fileapi.WithLargeSlotWait(cfg.UploadSlotWait), fileapi.WithEpochGuard(epochGuard(rel)), fileapi.WithHostLoad(hostLoad(rel, rooms)), fileapi.WithRetainedLoad(retainedLoad(rel, rooms)))
	timeout := cfg.ShutdownTimeout
	if timeout <= 0 {
		timeout = config.DefaultShutdownTimeout
	}
	handoff := &handOff{rel: rel, rooms: rooms, owns: cluster.IsSelf, timeout: handOffMinTimeout}
	cluster.OnPending(func([]string) { rel.RestartRestoreWindow() })
	cluster.OnChange(func(_, _ []string) { handoff.changed() })
	cluster.OnUnchanged(func([]string) { handoff.sweep() })
	rooms.Start()
	cluster.Start()

	srv := httpserver.New(cfg, staticFS, allowedOrigins, func(mux *http.ServeMux) {
		mux.HandleFunc("GET /hosting/discovery", discovery.Handler(cfg.PublicURL, cfg.AppName, cfg.Extensions, proofKeys))
		mux.Handle("POST /launch", launchHandler)
		files.RegisterRoutes(mux, cluster.Middleware)
		mux.Handle("GET /ws", cluster.Middleware(rel.Handler()))
		if fakeMode.enabled {
			mountFakeHost(mux, fakeHost, cfg.PublicURL, rel, cluster)
		}
	})
	// RegisterOnShutdown runs at the start of the HTTP stop, so the stop does not wait for the uploads in progress.
	srv.RegisterOnShutdown(files.CancelUploads)
	next := srv.Handler
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rel.NoteRequest()
		next.ServeHTTP(w, r)
	})
	return &Service{Server: srv, rooms: rooms, rel: rel, cluster: cluster, handoff: handoff, timeout: timeout}, nil
}

func newCluster(cfg config.Config) (*peers.Cluster, error) {
	var peerOpts []peers.Option
	if peerTransport != nil {
		peerOpts = append(peerOpts, peers.WithTransport(peerTransport))
	}
	if peerResolver != nil {
		peerOpts = append(peerOpts, peers.WithResolver(peerResolver))
	}
	peerOpts = append(peerOpts, peerExtraOptions...)
	peersCfg := peers.Config{DNS: cfg.DNSPeers, Peers: cfg.Peers, PeersFile: cfg.PeersFile, Self: cfg.PeerSelf}
	if fakePeers, ok := fakePeersConfig(cfg); ok {
		peersCfg = fakePeers
	}
	cluster, err := peers.New(peersCfg, peerOpts...)
	if err != nil {
		return nil, fmt.Errorf("app: build peer cluster: %w", err)
	}
	if cluster.Enabled() {
		slog.Info("app: multi-replica routing enabled", "source", peerSourceKind(cfg), "peers", firstSet(cfg.DNSPeers, cfg.Peers, cfg.PeersFile), "self", cfg.PeerSelf)
	}
	return cluster, nil
}

func peerSourceKind(cfg config.Config) string {
	switch {
	case cfg.DNSPeers != "":
		return "dns"
	case cfg.Peers != "":
		return "static"
	case cfg.PeersFile != "":
		return "file"
	}
	return "test file"
}

func firstSet(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// setupFakeHost applies the --fake-host dev mode. allowedOrigins gets the
// service's own PublicURL added, since the fake launch page posts a
// WOPISrc that points back at itself; a real deployment never takes
// this branch (fakeHostModeFor reads its own env var, not config, and
// additionally refuses to enable on a non-loopback PublicURL or ListenAddr).
func setupFakeHost(cfg config.Config) (fakeMode fakeHostMode, fakeHost *fakehost.Host, allowedOrigins []string) {
	allowedOrigins = cfg.AllowedWOPIOrigins
	fakeMode = fakeHostModeFor(cfg.PublicURL, cfg.ListenAddr)
	if fakeMode.enabled {
		logFakeHostWarning(fakeMode)
		hostURL := cfg.PublicURL
		if fakeMode.externalURL != "" {
			hostURL = fakeMode.externalURL
		} else {
			fakeHost = fakehost.New()
		}
		allowedOrigins = append(append([]string(nil), cfg.AllowedWOPIOrigins...), hostURL)
	}
	return fakeMode, fakeHost, allowedOrigins
}

// fakeFilesDir lets the launch accept the WOPISrc of the fake host, whose path has no /wopi/ segment.
func fakeFilesDir(mode fakeHostMode) launch.Option {
	if !mode.enabled {
		return func(*launch.Handler) {}
	}
	return launch.WithFilesDir(fakehost.BasePath)
}

func effectiveMaxMedia(cfg config.Config) int64 {
	maxMedia := cfg.MaxMediaBytes
	if maxMedia <= 0 {
		maxMedia = config.DefaultMaxMediaBytes(cfg.MaxImageBytes, cfg.MaxDocsBytes)
	}
	return maxMedia
}

func roomOptions(notify *relayNotifier, docsCodec *docsfile.Codec) []room.Option {
	return []room.Option{
		room.WithPacker(editors.Docs, docsCodec),
		room.WithOnConflictChange(func(fileID string, inConflict, saveStalled bool, reason string) {
			// An un-Observed PutDocument room has no fileID yet.
			if fileID == "" {
				return
			}
			notify.ConflictChanged(fileID, inConflict, saveStalled, reason)
		}),
		// ResolveConflict's reload branch drops the room's retained
		// document, so every client, not just the one that resolved it,
		// must reload to pick up the host's current content.
		room.WithOnReloadRequired(func(fileID string) {
			if fileID == "" {
				return
			}
			notify.ReloadRequired(fileID)
		}),
		room.WithOnTokenExpiring(func(fileID, userID string) {
			notify.TokenExpiring(fileID, userID)
		}),
		room.WithOnRoomDeleted(func(fileID string) {
			notify.rel.DropRoom(fileID)
		}),
		room.WithOnHostSaved(func(fileID string, saved room.SavedVersion) {
			notify.HostSaved(fileID, saved)
		}),
	}
}

func buildRelayConfig(cfg config.Config, fakeEnabled bool) relay.Config {
	relayCfg := relay.DefaultConfig()
	relayCfg.Editors = editors.Schemas()
	relayCfg.RestoreWindow = cfg.RestoreWindow
	if cfg.RestoreSeedTimeout > 0 {
		relayCfg.RestoreSeedTimeout = cfg.RestoreSeedTimeout
	}
	if fakeEnabled {
		applyFakeRelayTuning(&relayCfg)
	}
	if u, err := url.Parse(cfg.PublicURL); err == nil && u.Host != "" {
		relayCfg.OriginPatterns = []string{u.Host}
	}
	return relayCfg
}

// Shutdown stops the service in a fixed order and returns when each step has ended. It stops
// new requests and waits for the requests in progress. It flushes the dirty rooms to the host:
// each save sends its host-version event. It closes the relay sockets after the queued items
// of each connection, with 4410. It stops the cluster. A handoff in progress runs in parallel with the
// flush, so that it does not use the time of the flush: it saves and closes its room, and the flush
// neither saves that room again nor unlocks it. The HTTP stop and the flush each get
// the time of Config.ShutdownTimeout. A step that fails does not skip the next one.
func (s *Service) Shutdown(ctx context.Context) error {
	httpCtx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	httpErr := s.Server.Shutdown(httpCtx)
	if httpErr != nil {
		slog.Error("app: the HTTP server did not stop in time", "error", httpErr)
	}
	return errors.Join(httpErr, s.drain(ctx))
}

// drain runs the steps of Shutdown after the HTTP stop.
func (s *Service) drain(ctx context.Context) error {
	flushCtx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	handOffDone := make(chan struct{})
	go func() {
		defer close(handOffDone)
		s.handoff.stop(flushCtx)
	}()
	flushErr := s.rooms.Shutdown(flushCtx)
	<-handOffDone
	if flushErr != nil {
		slog.Error("room: shutdown flush did not complete cleanly", "error", flushErr)
	}
	s.rel.CloseAllAfterQueue(closeServerStops, "server stops")
	s.rel.Close()
	s.cluster.Close()
	return flushErr
}

// closeServerStops is the close code that tells a page to reconnect: the server stops.
const closeServerStops = 4410

// isSeeder tells if the session of claims is the seeder of the epoch that is now
// in its seed. It returns the epoch. Two pages of one user are two sessions.
func isSeeder(rel *relay.Relay, claims session.Claims) (string, bool) {
	in, ok := rel.RoomInfo(claims.FileID)
	if !ok || in.State != "waiting" || claims.ID == "" || in.SeederSessionID != claims.ID {
		return "", false
	}
	return in.Epoch, true
}

// hostLoad records the version of a host load as the base version of the room,
// only when the loading session is the seeder of the epoch that is now in its seed.
// A reader or a client that does not seed cannot move the base.
func hostLoad(rel *relay.Relay, rooms *room.Manager) fileapi.HostLoadFunc {
	return func(claims session.Claims, version string) {
		if epoch, ok := isSeeder(rel, claims); ok {
			rooms.NoteHostLoad(claims.WOPISrc, epoch, version)
			rel.NoteSeedBase(claims.FileID, epoch, version)
		}
	}
}

// retainedLoad moves the base version to the new epoch when the seeder loads the
// retained document of the room: the document still rests on the host version of the base.
func retainedLoad(rel *relay.Relay, rooms *room.Manager) fileapi.RetainedLoadFunc {
	return func(claims session.Claims) {
		if epoch, ok := isSeeder(rel, claims); ok {
			rel.NoteRetainedBase(claims.FileID, epoch, rooms.NoteRetainedLoad(claims.WOPISrc, epoch))
		}
	}
}

// restoreCheck is the restore hook of the relay. It unseals the session token itself, because the relay
// never holds the WOPI token, and applies the rule of room.Manager.VerifyRestore.
func restoreCheck(sessions *session.Manager, rooms *room.Manager) relay.RestoreCheck {
	return func(ctx context.Context, req relay.RestoreRequest) (string, error) {
		claims, err := sessions.Verify(req.Token)
		if err != nil || claims.FileID != req.FileID || !claims.CanWrite {
			return "", nil
		}
		return rooms.VerifyRestore(ctx, claims.WOPISrc, claims.FileID, claims.AccessToken, room.RestoreClaim{
			Epoch: req.Epoch, Instance: req.Instance, Next: req.Next, HostVersion: req.HostVersion,
		})
	}
}

// epochGuard adapts the relay to fileapi.EpochGuard. The relay answers a push
// only when the history of the room holds an edit: no edit, no write.
func epochGuard(rel *relay.Relay) fileapi.EpochGuard {
	return func(fileID string, req fileapi.PushRequest, fn fileapi.StoreFunc) fileapi.GuardResult {
		p := relay.Push{
			Epoch: req.Epoch, Pos: req.Pos, Session: req.Session, N: req.N, Exit: req.Exit,
			Later: relay.StoreFunc(req.Later),
		}
		switch rel.Push(fileID, p, relay.StoreFunc(fn)) {
		case relay.PushStored:
			return fileapi.GuardRan
		case relay.PushOlder:
			return fileapi.GuardOlder
		case relay.PushUnedited:
			return fileapi.GuardUnedited
		}
		return fileapi.GuardStale
	}
}

// Names of the relay events that the application sends. docs/PROTOCOL.md
// section 13.1 lists them.
const (
	eventConflictState  = "conflict-state"
	eventReloadRequired = "reload-required"
	eventTokenExpiring  = "token-expiring"
)

// realtimeNotifier carries the room Manager events that the relay must
// push to the clients of one room.
type realtimeNotifier interface {
	ConflictChanged(fileID string, inConflict, saveStalled bool, reason string)
	ReloadRequired(fileID string)
	TokenExpiring(fileID, userID string)
	HostSaved(fileID string, saved room.SavedVersion)
}

var _ realtimeNotifier = (*relayNotifier)(nil)

// relayNotifier sends the notifications as relay events. Its rel and discard
// fields are set once, before the background loop of the room Manager starts.
//
// Lock order: the relay room lock, then the room Manager mutex. The relay calls
// Claims.Accepted, OnJoin, OnLeave, and the functions of IfEpoch and ReseedWith
// under its room lock, and these take the Manager mutex. The Manager calls each hook (conflict
// change, reload, token expiry, room deleted) after it released its mutex, so
// no path takes the Manager mutex and then calls into the relay.
type relayNotifier struct {
	rel     *relay.Relay
	discard func(fileID string)
}

// conflictStatePayload is the payload of the conflict-state event. It has
// the same shape as the answer of GET /api/file/conflict.
type conflictStatePayload struct {
	InConflict  bool   `json:"inConflict"`
	SaveStalled bool   `json:"saveStalled"`
	Reason      string `json:"reason"`
}

type tokenExpiringPayload struct {
	UserID string `json:"userId"`
}

func (n *relayNotifier) broadcast(fileID, name string, payload any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		slog.Error("app: encode relay event", "event", name, "error", err)
		return
	}
	n.rel.BroadcastToRoom(fileID, name, raw)
}

func (n *relayNotifier) ConflictChanged(fileID string, inConflict, saveStalled bool, reason string) {
	n.broadcast(fileID, eventConflictState, conflictStatePayload{InConflict: inConflict, SaveStalled: saveStalled, Reason: reason})
}

// ReloadRequired runs after the room Manager dropped the retained document, and
// while the Manager refuses each new document (the reloading flag). The new
// seeder reads GET /api/file and must get the host file, not the old document.
// The reseed drops the document again under the room lock and clears the flag,
// and from that point IfEpoch refuses each PUT of the old epoch.
//
// When no reseed starts, the handler discards the document itself, so the flag
// never stays set. A room in the state solo has no writer, so no PUT can pass
// IfEpoch for it: the discard cannot drop a document that a valid PUT stored.
func (n *relayNotifier) ReloadRequired(fileID string) {
	reseeded := false
	defer func() {
		if !reseeded {
			n.discard(fileID)
		}
	}()
	n.broadcast(fileID, eventReloadRequired, struct{}{})
	if beforeReseedHook != nil {
		beforeReseedHook(fileID)
	}
	reseeded = n.rel.ReseedWith(fileID, func() { n.discard(fileID) })
}

// HostSaved tells the relay that the host file holds the document of a full push. The relay drops the
// event when its room has another epoch or instance now.
func (n *relayNotifier) HostSaved(fileID string, saved room.SavedVersion) {
	if saved.Version == "" {
		return
	}
	n.rel.AnnounceHostVersion(fileID, relay.HostVersion{
		Version: saved.Version, Epoch: saved.Epoch, Instance: saved.Instance, CoverPos: saved.Pos, Saved: true,
	})
}

func (n *relayNotifier) TokenExpiring(fileID, userID string) {
	n.broadcast(fileID, eventTokenExpiring, tokenExpiringPayload{UserID: userID})
}

// sessionVerifier adapts session.Manager to relay.TokenVerifier. It drops
// the unsealed WOPI access token: the relay must never hold it.
//
// A client sends JOIN before any HTTP call, so the relay also registers the
// session in the room Manager, as fileapi does, through Claims.Accepted. The
// relay calls it when it accepts the JOIN, before OnJoin, so the Manager knows
// the file by then. A refused JOIN registers nothing: the Manager would take the
// WOPI lock for a session that never joined. The ownership check comes first: a
// replica that does not own the file must not create a room.
type sessionVerifier struct {
	sessions *session.Manager
	owns     func(fileID string) bool
	observer fileapi.Observer
}

func (v sessionVerifier) Verify(raw string) (relay.Claims, error) {
	claims, err := v.sessions.Verify(raw)
	if err != nil {
		return relay.Claims{}, err
	}
	out := relay.Claims{
		SessionID: claims.ID,
		FileID:    claims.FileID,
		UserID:    claims.UserID,
		UserName:  claims.UserName,
		CanWrite:  claims.CanWrite,
		Editor:    claims.Editor,
		ExpiresAt: claims.ExpiresAt,
	}
	if v.observer != nil && (v.owns == nil || v.owns(claims.FileID)) {
		out.Accepted = func() relay.Admission { return admit(v.observer, claims) }
		if c, ok := v.observer.(fileapi.SrcChecker); ok {
			out.Allowed = func() bool { return c.AllowsWOPISrc(claims) }
		}
	}
	return out, nil
}

// admit registers the session in the observer and reports whether the observer accepts it, and why not.
// An observer that is not an Admitter accepts every session.
func admit(o fileapi.Observer, claims session.Claims) relay.Admission {
	a, ok := o.(fileapi.Admitter)
	if !ok {
		o.Observe(claims)
		return relay.Admit
	}
	switch a.Admit(claims) {
	case fileapi.RefusedWOPISrc:
		return relay.AdmitWOPISrc
	case fileapi.RefusedEditor:
		return relay.AdmitEditor
	}
	return relay.Admit
}

// timestampedSigner adapts proof.Signer, which takes an explicit
// timestamp so its signing math stays testable against fixed ticks
// values, to wopiclient.RequestSigner, which does not; it supplies
// time.Now() at call time.
type timestampedSigner struct {
	signer proof.Signer
}

func (s timestampedSigner) Sign(accessToken, url string) (sig, sigOld, timestamp string) {
	return s.signer.SignRequest(accessToken, url, time.Now())
}
