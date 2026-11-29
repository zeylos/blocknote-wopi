package app_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/app"
	"github.com/zeylos/blocknote-wopi/internal/proof"
)

func newFakeFilesServer(t *testing.T, fake bool) http.Handler {
	t.Helper()
	if fake {
		t.Setenv("BLOCKNOTE_WOPI_FAKE_HOST", "1")
	}
	var handler http.Handler
	app.SetWOPIHTTPClient(t, &http.Client{Transport: inProcess{&handler}})
	cfg := testFakeHostConfig(t)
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
	handler = srv.Handler
	return handler
}

// inProcess serves the WOPI calls of the server through its own handler, with no socket.
type inProcess struct{ h *http.Handler }

func (p inProcess) RoundTrip(r *http.Request) (*http.Response, error) {
	rec := httptest.NewRecorder()
	(*p.h).ServeHTTP(rec, r)
	return rec.Result(), nil
}

func do(h http.Handler, method, target, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

type fakeFileState struct {
	Size     int64  `json:"size"`
	Version  string `json:"version"`
	PutCount int    `json:"putCount"`
	Hash     string `json:"hash"`
}

func fileState(t *testing.T, h http.Handler, file string) fakeFileState {
	t.Helper()
	target := "/fakewopi/_state"
	if file != "" {
		target += "?file=" + url.QueryEscape(file)
	}
	rec := do(h, http.MethodGet, target, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s: status = %d, body: %s", target, rec.Code, rec.Body.String())
	}
	var st fakeFileState
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode state: %v", err)
	}
	return st
}

// launchConfig runs the fake launch and the real POST /launch, and returns the injected configuration.
func launchConfig(t *testing.T, h http.Handler, user, file string) map[string]any {
	t.Helper()
	target := "/fakewopi/launch?user=" + user
	if file != "" {
		target += "&file=" + url.QueryEscape(file)
	}
	rec := do(h, http.MethodGet, target, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s: status = %d, body: %s", target, rec.Code, rec.Body.String())
	}
	token := extractAttr(t, rec.Body.String(), `name="access_token" value="`)
	action, err := url.Parse(extractAttr(t, rec.Body.String(), `action="`))
	if err != nil {
		t.Fatal(err)
	}
	form := url.Values{
		"access_token":     {token},
		"access_token_ttl": {strconv.FormatInt(time.Now().Add(time.Hour).UnixMilli(), 10)},
	}
	req := httptest.NewRequest(http.MethodPost, "/launch?"+url.Values{"WOPISrc": {action.Query().Get("WOPISrc")}}.Encode(), strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	lr := httptest.NewRecorder()
	h.ServeHTTP(lr, req)
	if lr.Code != http.StatusOK {
		t.Fatalf("POST /launch: status = %d, body: %s", lr.Code, lr.Body.String())
	}
	const open = `<script type="application/json" id="mw-config">`
	body := lr.Body.String()
	rest := body[strings.Index(body, open)+len(open):]
	var cfg map[string]any
	if err := json.Unmarshal([]byte(rest[:strings.Index(rest, "</script>")]), &cfg); err != nil {
		t.Fatalf("decode config: %v", err)
	}
	return cfg
}

func TestFakeHostDefaultFileAndEditor(t *testing.T) {
	h := newFakeFilesServer(t, true)
	cfg := launchConfig(t, h, "alice", "")
	if cfg["fileId"] != "f-local" || cfg["fileName"] != "f-local.md" || cfg["editor"] != "md" || cfg["canWrite"] != true {
		t.Errorf("default launch config = %v", cfg)
	}
	if st := fileState(t, h, ""); st.Size != 0 || st.PutCount != 0 {
		t.Errorf("default state = %+v", st)
	}
}

func TestFakeHostLaunchesAnyFileWithAnEditor(t *testing.T) {
	h := newFakeFilesServer(t, true)
	for _, tt := range []struct{ file, id, editor string }{
		{"notes.txt", "notes-txt", "txt"},
		{"a_b-c.docs", "a_b-c-docs", "docs"},
		{"other.md", "other-md", "md"},
	} {
		cfg := launchConfig(t, h, "alice", tt.file)
		if cfg["fileId"] != tt.id || cfg["fileName"] != tt.file || cfg["editor"] != tt.editor {
			t.Errorf("%s: config = %v", tt.file, cfg)
		}
		if st := fileState(t, h, tt.file); st.Size != 0 {
			t.Errorf("%s: a new file must start with zero bytes, got %+v", tt.file, st)
		}
	}
}

func TestFakeHostUsers(t *testing.T) {
	h := newFakeFilesServer(t, true)
	for user, want := range map[string]bool{"alice": true, "carol": true, "bob": false} {
		cfg := launchConfig(t, h, user, "")
		if cfg["canWrite"] != want || cfg["userId"] != user {
			t.Errorf("%s: config = %v, want canWrite %v", user, cfg, want)
		}
	}
	if rec := do(h, http.MethodGet, "/fakewopi/launch?user=mallory", ""); rec.Code != http.StatusBadRequest {
		t.Errorf("unknown user: status = %d, want 400", rec.Code)
	}
}

func TestFakeHostRefusesBadFileNames(t *testing.T) {
	h := newFakeFilesServer(t, true)
	for _, name := range []string{"../x.md", "a/b.md", "a b.md", "a.pdf", "noext", ".md", "a.md.md", "%00.md", strings.Repeat("a", 49) + ".md"} {
		q := "?file=" + url.QueryEscape(name)
		for _, req := range []struct{ method, path string }{
			{http.MethodGet, "/fakewopi/launch" + q + "&user=alice"},
			{http.MethodGet, "/fakewopi/_state" + q},
			{http.MethodGet, "/fakewopi/_file" + q},
			{http.MethodPut, "/fakewopi/_file" + q},
		} {
			if rec := do(h, req.method, req.path, "x"); rec.Code != http.StatusBadRequest {
				t.Errorf("%s %s: status = %d, want 400", req.method, req.path, rec.Code)
			}
		}
	}
}

func TestFakeHostFileEndpoints(t *testing.T) {
	h := newFakeFilesServer(t, true)
	if rec := do(h, http.MethodGet, "/fakewopi/_file?file=new.md", ""); rec.Code != http.StatusNotFound {
		t.Errorf("GET of an unknown file: status = %d, want 404", rec.Code)
	}
	if rec := do(h, http.MethodGet, "/fakewopi/_state?file=new.md", ""); rec.Code != http.StatusNotFound {
		t.Errorf("state of an unknown file: status = %d, want 404", rec.Code)
	}

	rec := do(h, http.MethodPut, "/fakewopi/_file?file=new.md", "# one\n")
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT: status = %d, body: %s", rec.Code, rec.Body.String())
	}
	first := fileState(t, h, "new.md")
	if first.Size != 6 || first.PutCount != 0 || first.Hash == "" || first.Version == "" {
		t.Errorf("state after PUT = %+v", first)
	}
	if got := do(h, http.MethodGet, "/fakewopi/_file?file=new.md", "").Body.String(); got != "# one\n" {
		t.Errorf("GET = %q", got)
	}

	// The other application changes the file: the version must change, as the room manager reads it.
	do(h, http.MethodPut, "/fakewopi/_file?file=new.md", "# two\n")
	second := fileState(t, h, "new.md")
	if second.Version == first.Version || second.Hash == first.Hash {
		t.Errorf("version and hash must change with the bytes: %+v then %+v", first, second)
	}

	// The host serves the same bytes and the same version through WOPI.
	cfgToken := do(h, http.MethodGet, "/fakewopi/launch?user=alice&file=new.md", "").Body.String()
	token := extractAttr(t, cfgToken, `name="access_token" value="`)
	get := do(h, http.MethodGet, "/fakewopi/files/new-md/contents?access_token="+token, "")
	body, _ := io.ReadAll(get.Body)
	if string(body) != "# two\n" || get.Header().Get("X-WOPI-ItemVersion") != second.Version {
		t.Errorf("WOPI GetFile = %q, version %q; want # two and %q", body, get.Header().Get("X-WOPI-ItemVersion"), second.Version)
	}
}

func TestFakeHostTestEndpointsAbsentWithoutFakeHost(t *testing.T) {
	h := newFakeFilesServer(t, false)
	for _, req := range []struct{ method, path string }{
		{http.MethodGet, "/fakewopi/launch?user=alice&file=a.md"},
		{http.MethodGet, "/fakewopi/_state?file=a.md"},
		{http.MethodGet, "/fakewopi/_file?file=a.md"},
		{http.MethodPut, "/fakewopi/_file?file=a.md"},
		{http.MethodGet, "/fakewopi/_relay?room=f-local"},
		{http.MethodGet, "/fakewopi/_peers"},
	} {
		rec := do(h, req.method, req.path, "secret")
		if strings.HasPrefix(rec.Header().Get("Content-Type"), "application/json") ||
			strings.Contains(rec.Body.String(), "access_token") || strings.Contains(rec.Body.String(), "secret") {
			t.Errorf("%s %s: status = %d, body %q; the endpoint must not exist", req.method, req.path, rec.Code, rec.Body.String())
		}
	}
	if rec := do(h, http.MethodGet, "/fakewopi/files/f-local", ""); rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), "BaseFileName") {
		t.Error("the fake WOPI host answers without the fake host mode")
	}
}

func TestFakeHostLaunchConfigHasTestHooks(t *testing.T) {
	h := newFakeFilesServer(t, true)
	if got := launchConfig(t, h, "alice", "")["testHooks"]; got != true {
		t.Errorf("testHooks = %v, want true in fake host mode", got)
	}
}

func TestSPARouteWithNoSessionSendsFrameAncestors(t *testing.T) {
	h := newFakeFilesServer(t, true)
	rec := do(h, http.MethodGet, "/launch", "")
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "frame-ancestors ") {
		t.Errorf("GET /launch: Content-Security-Policy = %q", csp)
	}
}

func launchFormTTL(t *testing.T, h http.Handler, target string) (int, int64) {
	t.Helper()
	rec := do(h, http.MethodGet, target, "")
	if rec.Code != http.StatusOK {
		return rec.Code, 0
	}
	ms, err := strconv.ParseInt(extractAttr(t, rec.Body.String(), `name="access_token_ttl" value="`), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	return rec.Code, ms
}

func TestFakeLaunchTTLParameter(t *testing.T) {
	h := newFakeFilesServer(t, true)

	before := time.Now()
	code, ms := launchFormTTL(t, h, "/fakewopi/launch?user=alice&ttl=3")
	if code != http.StatusOK {
		t.Fatalf("ttl=3: status %d", code)
	}
	if d := time.UnixMilli(ms).Sub(before); d < 2900*time.Millisecond || d > 4*time.Second {
		t.Errorf("ttl=3 gives a token that lives %v", d)
	}

	_, ms = launchFormTTL(t, h, "/fakewopi/launch?user=alice")
	if d := time.UnixMilli(ms).Sub(before); d < 9*time.Hour {
		t.Errorf("no ttl gives a token that lives %v, want about 10 h", d)
	}

	for _, bad := range []string{"0", "-5", "abc", "1.5"} {
		if code, _ := launchFormTTL(t, h, "/fakewopi/launch?user=alice&ttl="+bad); code != http.StatusBadRequest {
			t.Errorf("ttl=%s: status %d, want 400", bad, code)
		}
	}
}
