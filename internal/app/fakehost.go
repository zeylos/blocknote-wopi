package app

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fakehost"
	"github.com/zeylos/blocknote-wopi/internal/peers"
	"github.com/zeylos/blocknote-wopi/internal/relay"
	"github.com/zeylos/blocknote-wopi/internal/room"
)

// envFakeHost turns on the in-process fake WOPI host.
// Read directly with os.Getenv, not through internal/config: that package
// may still be under active change from other work in this repository,
// and a dev-only flag needs no validation or documented default that
// would earn it a place there.
const envFakeHost = "BLOCKNOTE_WOPI_FAKE_HOST"

// envFakeHostURL turns on the external fake WOPI host: the loopback URL of a
// cmd/fakewopi process. The editor mounts no host of its own and trusts this one.
const envFakeHostURL = "BLOCKNOTE_WOPI_FAKE_HOST_URL"

// fakeHostMode tells how NewServer runs the fake WOPI host.
type fakeHostMode struct {
	enabled bool
	// externalURL is the address of the external host. It is empty for the host in process.
	externalURL string
}

// fakeHostModeFor reports whether NewServer should mount the fake WOPI
// host, for a local Playwright suite and manual dev runs that need no
// Drive, no docker, and no signed proof. It also refuses to enable the
// fake host, logging why, when publicURL or listenAddr is not a loopback address: the
// fake host holds no auth check of its own, so serving it from anywhere
// reachable off the local machine would be a real vulnerability, not a
// dev convenience. The external host must be a loopback address too.
func fakeHostModeFor(publicURL, listenAddr string) fakeHostMode {
	external := os.Getenv(envFakeHostURL)
	if external == "" && os.Getenv(envFakeHost) != "1" {
		return fakeHostMode{}
	}
	if !fakehost.IsLoopbackURL(publicURL) {
		slog.Error("the fake WOPI host is refused: PublicURL is not a loopback host; "+
			"the fake WOPI host has no auth check of its own and must never be reachable off this machine",
			"publicURL", publicURL)
		return fakeHostMode{}
	}
	if !fakehost.IsLoopbackURL("http://" + listenAddr) {
		slog.Error("the fake WOPI host is refused: LISTEN_ADDR does not bind a loopback address; "+
			"the fake WOPI host has no auth check of its own and must never be reachable off this machine",
			"listenAddr", listenAddr)
		return fakeHostMode{}
	}
	if external != "" && !fakehost.IsLoopbackURL(external) {
		slog.Error(envFakeHostURL+" is refused: the address is not a loopback host", "url", external)
		return fakeHostMode{}
	}
	return fakeHostMode{enabled: true, externalURL: external}
}

// mountFakeHost wires the endpoints that the editor itself serves in fake host mode.
func mountFakeHost(mux *http.ServeMux, host *fakehost.Host, publicURL string, rel *relay.Relay, cluster *peers.Cluster) {
	if host != nil {
		host.Mount(mux, publicURL)
	}
	mux.HandleFunc("GET /fakewopi/_relay", handleFakeRelay(rel))
	mux.HandleFunc("GET /fakewopi/_peers", handleFakePeers(cluster))
}

// handleFakePeers reports the peer set of this replica, so that a test waits for a new set.
func handleFakePeers(cluster *peers.Cluster) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"enabled": cluster.Enabled(), "self": cluster.Self(), "peers": cluster.Peers()})
	}
}

// envFakeRelay holds a JSON object that shortens the limits of the relay, for
// tests with the fake host. It has no effect without the fake host.
// Keys: compactEntries, compactBytes, maxFrameBytes, emptyRoomTTLMs, seedTimeoutMs, snapshotTimeoutMs, maxConnsPerRoom, restoreRefusedWaitMs, restoreSeedTimeoutMs, restoreRetryDelayMs.
const envFakeRelay = "BLOCKNOTE_WOPI_FAKE_RELAY"

type fakeRelayTuning struct {
	CompactEntries    int `json:"compactEntries"`
	CompactBytes      int `json:"compactBytes"`
	MaxFrameBytes     int `json:"maxFrameBytes"`
	EmptyRoomTTLMs    int `json:"emptyRoomTTLMs"`
	SeedTimeoutMs     int `json:"seedTimeoutMs"`
	SnapshotTimeoutMs int `json:"snapshotTimeoutMs"`
	MaxConnsPerRoom   int `json:"maxConnsPerRoom"`
	// RestoreRefusedWaitMs is the wait after a refused JOIN with an epoch (default 3000).
	RestoreRefusedWaitMs int `json:"restoreRefusedWaitMs"`
	RestoreSeedTimeoutMs int `json:"restoreSeedTimeoutMs"`
	RestoreRetryDelayMs  int `json:"restoreRetryDelayMs"`
}

func applyFakeRelayTuning(cfg *relay.Config) {
	raw := os.Getenv(envFakeRelay)
	if raw == "" {
		return
	}
	var t fakeRelayTuning
	if err := json.Unmarshal([]byte(raw), &t); err != nil {
		slog.Error(envFakeRelay+" is not valid JSON; ignored", "error", err)
		return
	}
	cfg.CompactEntries = t.CompactEntries
	cfg.CompactBytes = t.CompactBytes
	cfg.MaxFrameBytes = t.MaxFrameBytes
	cfg.EmptyRoomTTL = time.Duration(t.EmptyRoomTTLMs) * time.Millisecond
	cfg.SeedTimeout = time.Duration(t.SeedTimeoutMs) * time.Millisecond
	cfg.SnapshotTimeout = time.Duration(t.SnapshotTimeoutMs) * time.Millisecond
	cfg.MaxConnsPerRoom = t.MaxConnsPerRoom
	cfg.RestoreRefusedWait = time.Duration(t.RestoreRefusedWaitMs) * time.Millisecond
	cfg.RestoreSeedTimeout = time.Duration(t.RestoreSeedTimeoutMs) * time.Millisecond
	cfg.RestoreRetryDelay = time.Duration(t.RestoreRetryDelayMs) * time.Millisecond
	slog.Warn(envFakeRelay+" shortens the relay limits; development only", "tuning", raw)
}

// envFakeSave holds a JSON object that shortens the save schedule of the room manager, for tests
// with the fake host. It has no effect without the fake host.
// Keys: saveIntervalMs, idleFlushMs, closeGraceMs, lockRefreshMs, stalledWindowMs, pollMs.
const envFakeSave = "BLOCKNOTE_WOPI_FAKE_SAVE"

type fakeSaveTuning struct {
	SaveIntervalMs  int `json:"saveIntervalMs"`
	IdleFlushMs     int `json:"idleFlushMs"`
	CloseGraceMs    int `json:"closeGraceMs"`
	LockRefreshMs   int `json:"lockRefreshMs"`
	StalledWindowMs int `json:"stalledWindowMs"`
	PollMs          int `json:"pollMs"`
}

func fakeRoomOptions() []room.Option {
	raw := os.Getenv(envFakeSave)
	if raw == "" {
		return nil
	}
	var t fakeSaveTuning
	if err := json.Unmarshal([]byte(raw), &t); err != nil {
		slog.Error(envFakeSave+" is not valid JSON; ignored", "error", err)
		return nil
	}
	ms := func(v int) time.Duration { return time.Duration(v) * time.Millisecond }
	slog.Warn(envFakeSave+" shortens the save schedule; development only", "tuning", raw)
	return []room.Option{
		room.WithTimings(room.Timings{
			SaveInterval: ms(t.SaveIntervalMs), IdleFlush: ms(t.IdleFlushMs), CloseGrace: ms(t.CloseGraceMs),
			LockRefresh: ms(t.LockRefreshMs), StalledWindow: ms(t.StalledWindowMs),
		}),
		room.WithPollInterval(ms(t.PollMs)),
	}
}

// handleFakeRelay reports the state of one relay room, so that a test checks the
// log of the server instead of guessing.
func handleFakeRelay(rel *relay.Relay) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		in, ok := rel.RoomInfo(r.URL.Query().Get("room"))
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"instance": in.Instance, "gen": in.Gen, "epoch": in.Epoch, "state": in.State,
			"head": in.Head, "floor": in.Floor, "entries": in.Entries, "bytes": in.Bytes,
			"editor": in.Editor, "schema": in.Schema, "syncer": in.SyncerUserID, "seeder": in.SeederUserID,
			"conns": in.Conns, "writers": in.Writers, "readers": in.Readers,
			"clientErrors": in.ClientErrors, "snapshotting": in.Snapshotting, "edited": in.Edited, "stored": in.Stored,
		})
	}
}

// logFakeHostWarning logs once, loudly, that fake-host mode is running.
func logFakeHostWarning(mode fakeHostMode) {
	if mode.externalURL != "" {
		slog.Warn(envFakeHostURL+": the editor trusts the external fake WOPI host; "+
			"this skips the real WOPI host and every production auth check — development only, never enable this in production",
			"url", mode.externalURL)
		return
	}
	slog.Warn("BLOCKNOTE_WOPI_FAKE_HOST=1: the in-process fake WOPI host is mounted at /fakewopi/; " +
		"this skips the real WOPI host, proof verification, and every production auth check — development only, never enable this in production")
}
