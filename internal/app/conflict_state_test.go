package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/app"
	"github.com/zeylos/blocknote-wopi/internal/proof"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
)

// conflictBroadcastHostPort is fixed, not kernel-assigned: some sandboxes'
// outbound TCP only reaches fixed ports. The room Manager's background
// save loop calls out through wopiclient's http.DefaultClient
// (wopiclient.New(nil, ...) in app.go) against cfg.PublicURL, so this
// server must genuinely listen there, unlike every other test in this
// package that only ever drives srv.Handler in-process.
const conflictBroadcastHostPort = "18101"

// TestConflictStateReachesThePollEndpoint checks that a foreign lock puts
// the room into conflict, and that a reload resolve clears it, through
// GET /api/file/conflict. The relay events of both changes have their own
// test in relay_chain_test.go.
func TestConflictStateReachesThePollEndpoint(t *testing.T) {
	t.Setenv("BLOCKNOTE_WOPI_FAKE_HOST", "1")

	cfg := testFakeHostConfig(t)
	cfg.PublicURL = "http://127.0.0.1:" + conflictBroadcastHostPort
	proofKeys, err := proof.Load(cfg)
	if err != nil {
		t.Fatalf("proof.Load() error = %v", err)
	}
	staticFS := fstest.MapFS{
		"index.html": {Data: []byte(`<script type="application/json" id="mw-config">{}</script>`)},
	}
	srv, err := app.NewServer(cfg, staticFS, proofKeys)
	if err != nil {
		t.Fatalf("NewServer() error = %v", err)
	}
	mux := srv.Handler

	lis, err := net.Listen("tcp", "127.0.0.1:"+conflictBroadcastHostPort)
	if err != nil {
		t.Fatalf("listen on fixed test port %s: %v", conflictBroadcastHostPort, err)
	}
	realSrv := httptest.NewUnstartedServer(mux)
	realSrv.Listener = lis
	realSrv.Start()
	t.Cleanup(realSrv.Close)
	// Best-effort: RegisterOnShutdown hooks (including the room Manager's
	// own Shutdown flush) run on their own goroutines and are not waited
	// on by srv.Shutdown, so this cannot guarantee the background loop
	// has stopped by the time this test returns; closing the real
	// listener above is what actually makes any straggling call harmless
	// (a plain connection error, not a shared-state race).
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	})

	accessToken, wopiSrc := fakeLaunch(t, mux, "alice")

	// Plant a foreign lock directly at the mounted fake WOPI host, the
	// same way internal/room/host_test.go's TestForeignLockEntersConflict
	// does against its own standalone host: any authenticated token can
	// set an arbitrary lock value (a WOPI lock is a bare string, not tied
	// to one user), so alice's own token is enough to simulate a
	// different editor already holding the file.
	const foreignLock = "some-other-editor-lock"
	lockReq := httptest.NewRequest(http.MethodPost, "/fakewopi/files/f-local?access_token="+accessToken, nil)
	lockReq.Header.Set("X-WOPI-Override", "LOCK")
	lockReq.Header.Set("X-WOPI-Lock", foreignLock)
	lockRec := httptest.NewRecorder()
	mux.ServeHTTP(lockRec, lockReq)
	if lockRec.Code != http.StatusOK {
		t.Fatalf("plant a foreign lock: status = %d, body: %s", lockRec.Code, lockRec.Body.String())
	}

	sessionToken, fileID := realLaunch(t, mux, accessToken, wopiSrc)
	if fileID != "f-local" {
		t.Fatalf("launched fileID = %q, want f-local", fileID)
	}

	// The epoch check of PUT /api/file needs a live relay room.
	hc := relaytest.Serve(t, mux).Client
	seeder := relaytest.Dial(t, hc, "ws://relay/ws?room="+fileID, "alice")
	seeder.Join(sessionToken)
	welcome := relaytest.Expect[relaytest.Welcome](seeder)
	relaytest.Expect[relaytest.SeedRequest](seeder)
	seeder.Seeded()
	relaytest.Wait[relaytest.Synced](seeder, nil)
	edit(t, seeder)

	// A PutDocument wakes the Manager's background loop; it tries to lock
	// the room's file, hits the foreign lock 409, and enters conflict.
	putReq := httptest.NewRequest(http.MethodPut, "/api/file?pos=0&n=1&epoch="+welcome.Epoch, bytes.NewReader([]byte("document-bytes")))
	putReq.Header.Set("Authorization", "Bearer "+sessionToken)
	putRec := httptest.NewRecorder()
	mux.ServeHTTP(putRec, putReq)
	if putRec.Code != http.StatusNoContent {
		t.Fatalf("PUT /api/file: status = %d, body: %s", putRec.Code, putRec.Body.String())
	}

	waitForConflictState(t, mux, sessionToken, true)

	resolveReq := httptest.NewRequest(http.MethodPost, "/api/file/conflict/resolve", strings.NewReader(`{"overwrite":false}`))
	resolveReq.Header.Set("Authorization", "Bearer "+sessionToken)
	resolveRec := httptest.NewRecorder()
	mux.ServeHTTP(resolveRec, resolveReq)
	if resolveRec.Code != http.StatusNoContent {
		t.Fatalf("POST /api/file/conflict/resolve: status = %d, body: %s", resolveRec.Code, resolveRec.Body.String())
	}

	waitForConflictState(t, mux, sessionToken, false)
}

// waitForConflictState polls GET /api/file/conflict until inConflict
// equals want. The Manager's background loop reacts to a wake() call
// asynchronously, so the state does not change at once.
func waitForConflictState(t *testing.T, mux http.Handler, sessionToken string, want bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		req := httptest.NewRequest(http.MethodGet, "/api/file/conflict", nil)
		req.Header.Set("Authorization", "Bearer "+sessionToken)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		var state struct {
			InConflict bool `json:"inConflict"`
		}
		if rec.Code == http.StatusOK && json.Unmarshal(rec.Body.Bytes(), &state) == nil && state.InConflict == want {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for inConflict = %v", want)
}

// realLaunch drives the real POST /launch flow (the request the fake
// host's auto-submitting form targets) and pulls the minted session token
// and fileId out of the rendered #mw-config script tag.
func realLaunch(t *testing.T, mux http.Handler, accessToken, wopiSrc string) (sessionToken, fileID string) {
	t.Helper()
	return realLaunchTTL(t, mux, accessToken, wopiSrc, time.Hour)
}

// realLaunchTTL is realLaunch with an access token that lives for ttl.
func realLaunchTTL(t *testing.T, mux http.Handler, accessToken, wopiSrc string, ttl time.Duration) (sessionToken, fileID string) {
	t.Helper()
	ttlMillis := strconv.FormatInt(time.Now().Add(ttl).UnixMilli(), 10)
	form := "access_token=" + accessToken + "&access_token_ttl=" + ttlMillis
	req := httptest.NewRequest(http.MethodPost, "/launch?WOPISrc="+wopiSrc, strings.NewReader(form))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /launch: status = %d, body: %s", rec.Code, rec.Body.String())
	}

	const open = `<script type="application/json" id="mw-config">`
	const closeTag = `</script>`
	body := rec.Body.String()
	i := strings.Index(body, open)
	if i == -1 {
		t.Fatalf("launch page missing #mw-config: %s", body)
	}
	rest := body[i+len(open):]
	j := strings.Index(rest, closeTag)
	if j == -1 {
		t.Fatalf("launch page #mw-config missing closing tag: %s", body)
	}

	var cfg struct {
		FileID       string `json:"fileId"`
		SessionToken string `json:"sessionToken"`
	}
	if err := json.Unmarshal([]byte(rest[:j]), &cfg); err != nil {
		t.Fatalf("decode #mw-config %q: %v", rest[:j], err)
	}
	if cfg.SessionToken == "" {
		t.Fatalf("launch page carries no sessionToken: %s", body)
	}
	return cfg.SessionToken, cfg.FileID
}
