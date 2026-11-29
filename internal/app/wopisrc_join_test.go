package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/coder/websocket"

	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/launch"
	"github.com/zeylos/blocknote-wopi/internal/relay"
	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
	"github.com/zeylos/blocknote-wopi/internal/room"
	"github.com/zeylos/blocknote-wopi/internal/session"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

func mintJoinTokenFor(t *testing.T, sessions *session.Manager, wopiSrc, file, user string) string {
	t.Helper()
	tok, err := sessions.Mint(session.MintParams{
		FileID: file, WOPISrc: wopiSrc, UserID: user, UserName: user,
		CanWrite: true, AccessToken: "wopi-token-" + user, ExpiresAt: time.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	return tok
}

func TestJoinNeedsTheWOPISrcOfTheRoom(t *testing.T) {
	sessions, err := session.New([]byte("a test secret with enough entropy"))
	if err != nil {
		t.Fatal(err)
	}
	rooms := room.NewManager(nil, room.Config{}, room.SystemClock)
	cfg := relay.DefaultConfig()
	cfg.Editors = editors.Schemas()
	rel := relay.New(cfg, sessionVerifier{sessions: sessions, observer: rooms},
		relay.WithRoomEvents(rooms))
	t.Cleanup(rel.Close)
	srv := relaytest.Serve(t, rel.Handler())

	const base = "https://drive.example/api/v1.0/wopi/files/f1"
	first := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "alice")
	first.Join(mintJoinTokenFor(t, sessions, base+"/", "f1", "alice"))
	relaytest.Expect[relaytest.Welcome](first)

	other := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "mallory")
	other.Join(mintJoinTokenFor(t, sessions, "https://drive.example/other/wopi/files/f1", "f1", "mallory"))
	frames, code := other.UntilClose()
	if code != websocket.StatusCode(4403) || len(frames) != 0 {
		t.Fatalf("a session with another WOPISrc got close code %d and %d frames, want 4403 and none", code, len(frames))
	}

	same := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "bob")
	same.Join(mintJoinTokenFor(t, sessions, base, "f1", "bob"))
	relaytest.Expect[relaytest.Welcome](same)
}

type srcClient struct{}

func (srcClient) CheckFileInfo(_ context.Context, _, token string) (wopiclient.FileInfo, error) {
	return wopiclient.FileInfo{BaseFileName: "doc.md", UserID: token, UserCanWrite: true}, nil
}

var sessionTokenPattern = regexp.MustCompile(`"sessionToken":"([^"]+)"`)

func launchSession(t *testing.T, h http.Handler, wopiSrc, user string) string {
	t.Helper()
	form := url.Values{"access_token": {user}, "access_token_ttl": {strconv.FormatInt(time.Now().Add(time.Hour).UnixMilli(), 10)}}
	req := httptest.NewRequest(http.MethodPost, "/launch?WOPISrc="+url.QueryEscape(wopiSrc), strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	m := sessionTokenPattern.FindStringSubmatch(rec.Body.String())
	if rec.Code != http.StatusOK || m == nil {
		t.Fatalf("launch of %q: status %d: %s", wopiSrc, rec.Code, rec.Body.String())
	}
	return m[1]
}

func TestLaunchesOfOneFileWithOtherLetterCaseJoinOneRoom(t *testing.T) {
	sessions, err := session.New([]byte("a test secret with enough entropy"))
	if err != nil {
		t.Fatal(err)
	}
	rooms := room.NewManager(nil, room.Config{}, room.SystemClock)
	cfg := relay.DefaultConfig()
	cfg.Editors = editors.Schemas()
	rel := relay.New(cfg, sessionVerifier{sessions: sessions, observer: rooms}, relay.WithRoomEvents(rooms))
	t.Cleanup(rel.Close)
	srv := relaytest.Serve(t, rel.Handler())
	index := fstest.MapFS{"index.html": {Data: []byte(`<script type="application/json" id="mw-config">{}</script>`)}}
	launcher := launch.New(srcClient{}, sessions, index, []string{"https://drive.example"})

	spellings := []string{
		"HTTPS://DRIVE.EXAMPLE/api/v1.0/wopi/files/f1/",
		"https://drive.example:443/api/v1.0/wopi/files/f1/",
		"https://Drive.Example/api/v1.0/wopi/files/f1/",
	}
	for i, src := range spellings {
		user := "user" + strconv.Itoa(i)
		c := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", user)
		c.Join(launchSession(t, launcher, src, user))
		relaytest.Expect[relaytest.Welcome](c)
	}
}

type admissionGate struct {
	*room.Manager
	deny string
}

func (g admissionGate) AllowsWOPISrc(session.Claims) bool { return true }

func (g admissionGate) Admit(c session.Claims) fileapi.Admission {
	if c.UserID == g.deny {
		return fileapi.RefusedWOPISrc
	}
	return g.Manager.Admit(c)
}

func TestJoinRefusedByTheAdmissionGets4403AndNoFrame(t *testing.T) {
	sessions, err := session.New([]byte("a test secret with enough entropy"))
	if err != nil {
		t.Fatal(err)
	}
	rooms := room.NewManager(nil, room.Config{}, room.SystemClock)
	var observer fileapi.Observer = admissionGate{Manager: rooms, deny: "mallory"}
	cfg := relay.DefaultConfig()
	cfg.Editors = editors.Schemas()
	events := &joinLog{}
	rel := relay.New(cfg, sessionVerifier{sessions: sessions, observer: observer}, relay.WithRoomEvents(events))
	t.Cleanup(rel.Close)
	srv := relaytest.Serve(t, rel.Handler())

	const src = "https://drive.example/api/v1.0/wopi/files/f1"
	alice := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "alice")
	alice.Join(mintJoinTokenFor(t, sessions, src, "f1", "alice"))
	relaytest.Expect[relaytest.Welcome](alice)

	mallory := relaytest.Dial(t, srv.Client, "ws://relay/ws?room=f1", "mallory")
	mallory.Join(mintJoinTokenFor(t, sessions, src, "f1", "mallory"))
	frames, code := mallory.UntilClose()
	if code != websocket.StatusCode(4403) || len(frames) != 0 {
		t.Fatalf("a refused admission got close code %d and %d frames, want 4403 and none", code, len(frames))
	}
	if got := events.users(); len(got) != 1 || got[0] != "alice" {
		t.Fatalf("the room counted the joins %v, want only alice", got)
	}
}

type joinLog struct {
	mu   sync.Mutex
	list []string
}

func (l *joinLog) OnJoin(_, user string, _ bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.list = append(l.list, user)
}

func (l *joinLog) OnLeave(string, string, bool) {}

func (l *joinLog) users() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.list...)
}

type fixedAdmitter struct{ reason fileapi.Admission }

func (fixedAdmitter) Observe(session.Claims) {}

func (a fixedAdmitter) Admit(session.Claims) fileapi.Admission { return a.reason }

func TestAdmitMapsTheReasonToTheRelay(t *testing.T) {
	tests := []struct {
		reason fileapi.Admission
		want   relay.Admission
	}{
		{fileapi.Admitted, relay.Admit},
		{fileapi.RefusedWOPISrc, relay.AdmitWOPISrc},
		{fileapi.RefusedEditor, relay.AdmitEditor},
	}
	for _, tt := range tests {
		if got := admit(fixedAdmitter{tt.reason}, session.Claims{}); got != tt.want {
			t.Errorf("admit(%v) = %v, want %v", tt.reason, got, tt.want)
		}
	}
}
