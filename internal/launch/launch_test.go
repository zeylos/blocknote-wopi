package launch_test

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/hostadapter"
	"github.com/zeylos/blocknote-wopi/internal/launch"
	"github.com/zeylos/blocknote-wopi/internal/session"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

const indexHTML = `<!doctype html>
<html>
<body>
<script type="application/json" id="mw-config">{}</script>
</body>
</html>
`

// newWOPIClient starts handler on a Unix domain socket, following the
// pattern in internal/wopiclient/client_test.go: some sandboxes block
// outbound loopback TCP but allow Unix sockets.
func newWOPIClient(t *testing.T, handler http.HandlerFunc) *wopiclient.Client {
	t.Helper()
	sockPath := filepath.Join(t.TempDir(), "wopi.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen on unix socket: %v", err)
	}
	srv := &http.Server{Handler: handler}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { srv.Close() })

	httpClient := &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", sockPath)
			},
		},
	}
	return wopiclient.New(httpClient, nil, hostadapter.NewDrive())
}

func testSessions(t *testing.T) *session.Manager {
	t.Helper()
	m, err := session.New([]byte("a test secret with enough entropy"))
	if err != nil {
		t.Fatalf("session.New() error = %v", err)
	}
	return m
}

func testFS() fstest.MapFS {
	return fstest.MapFS{
		"index.html": {Data: []byte(indexHTML)},
	}
}

func launchRequest(wopiSrc, accessToken string, ttl time.Time) *http.Request {
	form := url.Values{
		"access_token":     {accessToken},
		"access_token_ttl": {strconv.FormatInt(ttl.UnixMilli(), 10)},
	}
	target := "/launch?WOPISrc=" + url.QueryEscape(wopiSrc) + "&lang=en&closebutton=1"
	req := httptest.NewRequest(http.MethodPost, target, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	return req
}

func extractConfig(t *testing.T, body string) map[string]any {
	t.Helper()
	const open = `<script type="application/json" id="mw-config">`
	const closeTag = `</script>`
	start := strings.Index(body, open)
	if start == -1 {
		t.Fatalf("body has no mw-config script tag: %s", body)
	}
	start += len(open)
	end := strings.Index(body[start:], closeTag)
	if end == -1 {
		t.Fatalf("mw-config script tag has no closing tag: %s", body)
	}
	var cfg map[string]any
	if err := json.Unmarshal([]byte(body[start:start+end]), &cfg); err != nil {
		t.Fatalf("mw-config blob is not valid JSON: %v\nblob: %s", err, body[start:start+end])
	}
	return cfg
}

func TestLaunchSuccess(t *testing.T) {
	handler := func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("access_token") != "tok" {
			t.Errorf("access_token = %q, want tok", r.URL.Query().Get("access_token"))
		}
		info := wopiclient.FileInfo{
			BaseFileName:     "doc.md",
			UserID:           "u1",
			UserFriendlyName: "Ada Lovelace",
			UserCanWrite:     true,
			Version:          "etag1",
		}
		body, _ := json.Marshal(info)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	}
	client := newWOPIClient(t, handler)
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	wopiSrc := "http://wopi.test/api/v1.0/wopi/files/file-42"
	// The JWT exp claim is a whole-second NumericDate, so the round trip
	// through Mint/Verify loses sub-second precision; truncate to match.
	expiresAt := time.Now().Add(10 * time.Hour).Truncate(time.Second)
	req := launchRequest(wopiSrc, "tok", expiresAt)
	rec := httptest.NewRecorder()

	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}
	checkLaunchHeaders(t, rec)

	cfg := extractConfig(t, rec.Body.String())
	checkLaunchConfig(t, cfg)

	sessionToken, _ := cfg["sessionToken"].(string)
	if sessionToken == "" {
		t.Fatal("sessionToken is empty")
	}

	claims, err := testSessionsVerify(t, sessionToken)
	if err != nil {
		t.Fatalf("session verify of the minted token: %v", err)
	}
	if claims.Editor != "md" {
		t.Errorf("claims.Editor = %q, want md", claims.Editor)
	}
	if claims.FileID != "file-42" || claims.WOPISrc != wopiSrc || claims.AccessToken != "tok" {
		t.Errorf("claims = %+v, unexpected fields", claims)
	}
	if claims.UserID != "u1" || claims.UserName != "Ada Lovelace" || !claims.CanWrite {
		t.Errorf("claims = %+v, want the user u1, Ada Lovelace, with write access", claims)
	}
	if !claims.ExpiresAt.Equal(expiresAt) {
		t.Errorf("claims.ExpiresAt = %v, want %v", claims.ExpiresAt, expiresAt)
	}
}

func checkLaunchHeaders(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	if ct := rec.Header().Get("Content-Type"); ct != "text/html; charset=utf-8" {
		t.Errorf("Content-Type = %q", ct)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", cc)
	}
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.HasSuffix(csp, "; frame-ancestors http://wopi.test") {
		t.Errorf("Content-Security-Policy = %q, want the frame-ancestors of the allowed origin at its end", csp)
	}
}

func checkLaunchConfig(t *testing.T, cfg map[string]any) {
	t.Helper()
	for _, c := range []struct {
		key  string
		want any
	}{
		{"fileId", "file-42"},
		{"fileName", "doc.md"},
		{"editor", "md"},
		{"userId", "u1"},
		{"userName", "Ada Lovelace"},
		{"canWrite", true},
		{"apiBase", "/api"},
		{"wsPath", "/ws"},
	} {
		if cfg[c.key] != c.want {
			t.Errorf("%s = %v, want %v", c.key, cfg[c.key], c.want)
		}
	}
	for _, removed := range []string{"socketPath", "maxImageBytes", "testHooks"} {
		if _, present := cfg[removed]; present {
			t.Errorf("cfg[%s] is present, want it absent", removed)
		}
	}
}

// testSessionsVerify rebuilds a Manager with the same fixed test secret
// testSessions uses, so the test can verify a token minted by a handler
// built from a separate Manager instance.
func testSessionsVerify(t *testing.T, raw string) (session.Claims, error) {
	t.Helper()
	m, err := session.New([]byte("a test secret with enough entropy"))
	if err != nil {
		t.Fatalf("session.New() error = %v", err)
	}
	return m.Verify(raw)
}

func TestLaunchEscapesFileNameAgainstScriptInjection(t *testing.T) {
	handler := func(w http.ResponseWriter, _ *http.Request) {
		info := wopiclient.FileInfo{
			BaseFileName: `nasty</script><script>alert(1)</script>.md`,
			UserID:       "u1",
			UserCanWrite: true,
		}
		body, _ := json.Marshal(info)
		_, _ = w.Write(body)
	}
	client := newWOPIClient(t, handler)
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	req := launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "tok", time.Now().Add(time.Hour))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	if strings.Count(body, "<script") != 1 {
		t.Errorf("body has %d <script tags, want exactly 1 (the mw-config tag); a fileName escaped a tag boundary:\n%s",
			strings.Count(body, "<script"), body)
	}
	cfg := extractConfig(t, body)
	if cfg["fileName"] != `nasty</script><script>alert(1)</script>.md` {
		t.Errorf("fileName round-trip = %v", cfg["fileName"])
	}
}

func TestLaunchTokenRejectedReturns403(t *testing.T) {
	handler := func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	}
	client := newWOPIClient(t, handler)
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	req := launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "bad-token", time.Now().Add(time.Hour))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403", rec.Code)
	}
}

func TestLaunchProofRejectedReturns502(t *testing.T) {
	handler := func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}
	client := newWOPIClient(t, handler)
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	req := launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "tok", time.Now().Add(time.Hour))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadGateway {
		t.Errorf("status = %d, want 502", rec.Code)
	}
}

func TestLaunchOtherWOPIFailureReturns502(t *testing.T) {
	handler := func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTeapot)
	}
	client := newWOPIClient(t, handler)
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	req := launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "tok", time.Now().Add(time.Hour))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadGateway {
		t.Errorf("status = %d, want 502", rec.Code)
	}
}

func TestLaunchMissingWOPISrcReturns400(t *testing.T) {
	client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	form := url.Values{"access_token": {"tok"}, "access_token_ttl": {strconv.FormatInt(time.Now().Add(time.Hour).UnixMilli(), 10)}}
	req := httptest.NewRequest(http.MethodPost, "/launch", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()

	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

func TestLaunchMissingAccessTokenReturns400(t *testing.T) {
	client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	req := launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "", time.Now().Add(time.Hour))
	rec := httptest.NewRecorder()

	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

func TestLaunchRelativeWOPISrcReturns400(t *testing.T) {
	client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	req := launchRequest("/api/v1.0/wopi/files/f1", "tok", time.Now().Add(time.Hour))
	rec := httptest.NewRecorder()

	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

// TestLaunchDisallowedOriginReturns403 checks the origin allowlist that
// blocks SSRF: a WOPISrc whose origin is not in the configured allowlist
// must never reach CheckFileInfo, and must never get a minted session.
func TestLaunchDisallowedOriginReturns403(t *testing.T) {
	var called bool
	client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) {
		called = true
		w.WriteHeader(http.StatusOK)
	})
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	req := launchRequest("http://attacker.example/api/v1.0/wopi/files/f1", "tok", time.Now().Add(time.Hour))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403", rec.Code)
	}
	if called {
		t.Error("a disallowed WOPISrc must never reach CheckFileInfo")
	}
}

// TestLaunchEmptyAllowlistRejectsEveryRequest checks that, with no
// configured origins, /launch refuses every request, even one whose
// WOPISrc would otherwise look fine.
func TestLaunchEmptyAllowlistRejectsEveryRequest(t *testing.T) {
	client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	h := launch.New(client, testSessions(t), testFS(), nil)

	req := launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "tok", time.Now().Add(time.Hour))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403", rec.Code)
	}
}

func TestLaunchPastAccessTokenTTLReturns400(t *testing.T) {
	client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	req := launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "tok", time.Now().Add(-time.Hour))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

func TestLaunchZeroAccessTokenTTLReturns400(t *testing.T) {
	client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	req := launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "tok", time.Unix(0, 0))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

// TestLaunchHugeAccessTokenTTLIsClamped checks the clamp: a session must
// never outlive maxSessionTTL, however far in the future the host's
// access_token_ttl claims to reach.
func TestLaunchHugeAccessTokenTTLIsClamped(t *testing.T) {
	handler := func(w http.ResponseWriter, _ *http.Request) {
		info := wopiclient.FileInfo{BaseFileName: "b.md", UserID: "u1", UserCanWrite: true}
		body, _ := json.Marshal(info)
		_, _ = w.Write(body)
	}
	client := newWOPIClient(t, handler)
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})

	before := time.Now()
	req := launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "tok", time.Now().Add(1000*time.Hour))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}
	cfg := extractConfig(t, rec.Body.String())
	sessionToken, _ := cfg["sessionToken"].(string)
	claims, err := testSessionsVerify(t, sessionToken)
	if err != nil {
		t.Fatalf("verify minted token: %v", err)
	}

	maxAllowed := before.Add(10 * time.Hour).Add(time.Minute) // slack for test wall-clock drift
	if claims.ExpiresAt.After(maxAllowed) {
		t.Errorf("ExpiresAt = %v, want clamped to about %v", claims.ExpiresAt, before.Add(10*time.Hour))
	}
}

// TestRenderPageAgainstEmbeddedIndexHTML guards against a change to the
// placeholder in web/static/index.html, which would break
// renderPage's literal placeholder match even though every other test
// here uses a hand-written fixture.
func TestRenderPageAgainstEmbeddedIndexHTML(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "web", "static", "index.html"))
	if err != nil {
		t.Fatalf("read web/static/index.html: %v", err)
	}
	fsys := fstest.MapFS{"index.html": {Data: data}}

	handler := func(w http.ResponseWriter, _ *http.Request) {
		info := wopiclient.FileInfo{BaseFileName: "b.md", UserID: "u1", UserCanWrite: true}
		body, _ := json.Marshal(info)
		_, _ = w.Write(body)
	}
	client := newWOPIClient(t, handler)
	h := launch.New(client, testSessions(t), fsys, []string{"http://wopi.test"})

	req := launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "tok", time.Now().Add(time.Hour))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}
	extractConfig(t, rec.Body.String()) // fails the test itself if the mw-config tag is missing
}

func TestLaunchEditorFollowsTheExtension(t *testing.T) {
	for name, want := range map[string]string{"a.md": "md", "B.TXT": "txt", "c.d.docs": "docs"} {
		client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) {
			body, _ := json.Marshal(wopiclient.FileInfo{BaseFileName: name, UserID: "u1", UserCanWrite: true})
			_, _ = w.Write(body)
		})
		h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "tok", time.Now().Add(time.Hour)))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: status = %d, body: %s", name, rec.Code, rec.Body.String())
		}
		cfg := extractConfig(t, rec.Body.String())
		if got := cfg["editor"]; got != want {
			t.Errorf("%s: editor = %v, want %s", name, got, want)
		}
		token, _ := cfg["sessionToken"].(string)
		if claims, err := testSessionsVerify(t, token); err != nil || claims.Editor != want {
			t.Errorf("%s: session editor = %q, error %v, want %s", name, claims.Editor, err, want)
		}
	}
}

func TestLaunchRejectsAnExtensionWithoutEditor(t *testing.T) {
	for _, name := range []string{"a.pdf", "README", "a."} {
		client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) {
			body, _ := json.Marshal(wopiclient.FileInfo{BaseFileName: name, UserID: "u1", UserCanWrite: true})
			_, _ = w.Write(body)
		})
		h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "tok", time.Now().Add(time.Hour)))
		if rec.Code != http.StatusUnsupportedMediaType {
			t.Errorf("%s: status = %d, want 415", name, rec.Code)
		}
		if strings.Contains(rec.Body.String(), "mw-config") || !strings.Contains(rec.Body.String(), "no editor") {
			t.Errorf("%s: unexpected body %q", name, rec.Body.String())
		}
	}
}

func launchOnce(t *testing.T, opts ...launch.Option) *httptest.ResponseRecorder {
	t.Helper()
	client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) {
		body, _ := json.Marshal(wopiclient.FileInfo{BaseFileName: "doc.md", UserID: "u1", UserCanWrite: true})
		_, _ = w.Write(body)
	})
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"}, opts...)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, launchRequest("http://wopi.test/api/v1.0/wopi/files/file-1", "tok", time.Now().Add(time.Hour)))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body: %s", rec.Code, rec.Body.String())
	}
	return rec
}

func TestLaunchPageSendsTheSecurityHeaders(t *testing.T) {
	rec := launchOnce(t)
	csp := rec.Header().Get("Content-Security-Policy")
	for _, want := range []string{
		"default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "connect-src 'self'",
		"object-src 'none'", "base-uri 'none'", "frame-ancestors http://wopi.test",
	} {
		if !strings.Contains(csp, want) {
			t.Errorf("Content-Security-Policy %q lacks %q", csp, want)
		}
	}
	if got := rec.Header().Get("Referrer-Policy"); got != "no-referrer" {
		t.Errorf("Referrer-Policy = %q", got)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q", got)
	}
}

func TestLaunchConfigTestHooksKey(t *testing.T) {
	if _, present := extractConfig(t, launchOnce(t).Body.String())["testHooks"]; present {
		t.Error("testHooks is present by default")
	}
	if _, present := extractConfig(t, launchOnce(t, launch.WithTestHooks(false)).Body.String())["testHooks"]; present {
		t.Error("testHooks is present when it is off")
	}
	if got := extractConfig(t, launchOnce(t, launch.WithTestHooks(true)).Body.String())["testHooks"]; got != true {
		t.Errorf("testHooks = %v, want true", got)
	}
}

func TestLaunchRefusesAMalformedWOPISrc(t *testing.T) {
	const origin = "http://wopi.test"
	for _, src := range []string{
		origin + "/api/v1.0/wopi/files/f1?x=1",
		origin + "/api/v1.0/wopi/files/f1?",
		origin + "/api/v1.0/wopi/files/f1#frag",
		origin + "/api/v1.0/wopi/files/f1#",
		"http://user@wopi.test/api/v1.0/wopi/files/f1",
		origin + "/api/v1.0/wopi/files/%66%31",
		origin + "/api/v1.0/wopi/files/f1%2F",
		origin + "/api/v1.0/wopi%2Ffiles/f1",
		origin + "/api/v1.0/wopi/files/../files/f1",
		origin + "/api/v1.0/wopi/files/./f1",
		origin + "/api/../wopi/files/f1",
		origin + "/api//wopi/files/f1",
		origin + "//wopi/files/f1",
		origin + "/api/v1.0/wopi/files/f1//",
		origin + "/api/v1.0/files/f1",
		origin + "/api/v1.0/xwopi/files/f1",
		origin + "/api/v1.0/wopi/files/f1/contents",
		origin + "/wopi/files/",
		origin + "/wopi/files/f.1",
		origin + "/wopi/files/f 1",
		origin + "/wopi/files/f1;x",
		origin + "/wopi/files/3FA85F64-5717-4562-B3FC-2C963F66AFA6",
		origin + "/wopi/files/3fa85f64-5717-4562-B3fc-2c963f66afa6",
		origin + "/wopi/files/3fa85f6457174562b3fc2c963f66afa6",
		origin + "/wopi/files/3FA85F6457174562B3FC2C963F66AFA6",
		origin + "/wopi/files/3fa85f6457174562-b3fc-2c963f66afa6",
		origin,
	} {
		t.Run(src, func(t *testing.T) {
			var called bool
			client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) {
				called = true
				w.WriteHeader(http.StatusOK)
			})
			h := launch.New(client, testSessions(t), testFS(), []string{origin})
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, launchRequest(src, "tok", time.Now().Add(time.Hour)))
			if rec.Code != http.StatusBadRequest {
				t.Errorf("status = %d, want 400", rec.Code)
			}
			if called {
				t.Error("a refused WOPISrc must never reach CheckFileInfo")
			}
		})
	}
}

func TestLaunchAcceptsTheWOPISrcFormsOfDrive(t *testing.T) {
	for _, src := range []string{
		"http://wopi.test/api/v1.0/wopi/files/3fa85f64-5717-4562-b3fc-2c963f66afa6",
		"http://wopi.test/api/v1.0/wopi/files/3fa85f64-5717-4562-b3fc-2c963f66afa6/",
		"http://wopi.test/wopi/files/f_1-A",
		"HTTP://WOPI.Test/wopi/files/f1",
	} {
		t.Run(src, func(t *testing.T) {
			client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) {
				_, _ = w.Write([]byte(`{"BaseFileName":"doc.md","UserId":"u1"}`))
			})
			h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"})
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, launchRequest(src, "tok", time.Now().Add(time.Hour)))
			if rec.Code != http.StatusOK {
				t.Errorf("status = %d, want 200: %s", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestLaunchFakeHostDirNeedsTheOption(t *testing.T) {
	client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"BaseFileName":"doc.md","UserId":"u1"}`))
	})
	src := "http://wopi.test/fakewopi/files/f1"
	for _, tc := range []struct {
		name string
		opts []launch.Option
		want int
	}{
		{"without the option", nil, http.StatusBadRequest},
		{"with the option", []launch.Option{launch.WithFilesDir("/fakewopi/files")}, http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"}, tc.opts...)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, launchRequest(src, "tok", time.Now().Add(time.Hour)))
			if rec.Code != tc.want {
				t.Errorf("status = %d, want %d", rec.Code, tc.want)
			}
		})
	}
}

type recordingClient struct{ srcs []string }

func (c *recordingClient) CheckFileInfo(_ context.Context, src, _ string) (wopiclient.FileInfo, error) {
	c.srcs = append(c.srcs, src)
	return wopiclient.FileInfo{BaseFileName: "doc.md", UserID: "u1"}, nil
}

func TestLaunchGivesOneWOPISrcToAllSpellingsOfAFile(t *testing.T) {
	const want = "https://drive.example/api/v1.0/wopi/files/f1/"
	spellings := []string{
		want,
		"HTTPS://DRIVE.EXAMPLE/api/v1.0/wopi/files/f1/",
		"https://Drive.Example:443/api/v1.0/wopi/files/f1/",
		"HTTPS://DRIVE.EXAMPLE:443/api/v1.0/wopi/files/f1/",
	}
	for _, allowed := range []string{"https://drive.example", "HTTPS://Drive.Example:443"} {
		client := &recordingClient{}
		sessions := testSessions(t)
		h := launch.New(client, sessions, testFS(), []string{allowed})
		for _, src := range spellings {
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, launchRequest(src, "tok", time.Now().Add(time.Hour)))
			if rec.Code != http.StatusOK {
				t.Fatalf("allowed %q, WOPISrc %q: status = %d, want 200: %s", allowed, src, rec.Code, rec.Body.String())
			}
			claims, err := sessions.Verify(extractConfig(t, rec.Body.String())["sessionToken"].(string))
			if err != nil {
				t.Fatal(err)
			}
			if claims.WOPISrc != want {
				t.Errorf("WOPISrc %q: session WOPISrc = %q, want %q", src, claims.WOPISrc, want)
			}
		}
		for _, got := range client.srcs {
			if got != want {
				t.Errorf("CheckFileInfo src = %q, want %q", got, want)
			}
		}
	}
}

func TestLaunchKeepsAnotherPortInTheWOPISrc(t *testing.T) {
	client := &recordingClient{}
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test:8080"})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, launchRequest("HTTP://WOPI.test:8080/wopi/files/f1", "tok", time.Now().Add(time.Hour)))
	if rec.Code != http.StatusOK || len(client.srcs) != 1 || client.srcs[0] != "http://wopi.test:8080/wopi/files/f1" {
		t.Fatalf("status = %d, srcs = %v", rec.Code, client.srcs)
	}
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.HasSuffix(csp, "frame-ancestors http://wopi.test:8080") {
		t.Errorf("Content-Security-Policy = %q", csp)
	}
}

func TestLaunchFrameAncestorsHaveNoDefaultPort(t *testing.T) {
	h := launch.New(&recordingClient{}, testSessions(t), testFS(), []string{"HTTPS://Drive.Example:443"})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, launchRequest("https://drive.example/wopi/files/f1", "tok", time.Now().Add(time.Hour)))
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.HasSuffix(csp, "frame-ancestors https://drive.example") {
		t.Errorf("Content-Security-Policy = %q, want a frame-ancestors with the canonical origin", csp)
	}
}
