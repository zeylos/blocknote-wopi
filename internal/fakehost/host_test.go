package fakehost

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

type fixture struct {
	t     *testing.T
	host  *Host
	mux   *http.ServeMux
	token string
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	h := New()
	mux := http.NewServeMux()
	h.Mount(mux, "http://127.0.0.1:9")
	return &fixture{t: t, host: h, mux: mux, token: h.mint("alice", FileID)}
}

// call runs the request on the mux in process: a loopback socket is not reliable in some sandboxes.
func (f *fixture) call(method, path string, headers map[string]string, body string) *http.Response {
	f.t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	f.mux.ServeHTTP(rec, req)
	return rec.Result()
}

func (f *fixture) wopi(op, tokenOverride string, headers map[string]string, body string) int {
	f.t.Helper()
	token := f.token
	if tokenOverride != "" {
		token = tokenOverride
	}
	base := BasePath + "/" + FileID
	q := "?access_token=" + token
	switch op {
	case wopiclient.OpCheckFileInfo:
		return f.call(http.MethodGet, base+q, nil, "").StatusCode
	case wopiclient.OpGetFile:
		return f.call(http.MethodGet, base+"/contents"+q, nil, "").StatusCode
	case wopiclient.OpPutFile:
		return f.call(http.MethodPost, base+"/contents"+q, map[string]string{"X-WOPI-Override": "PUT", "X-WOPI-Lock": headers["X-WOPI-Lock"]}, body).StatusCode
	case wopiclient.OpLock:
		return f.call(http.MethodPost, base+q, map[string]string{"X-WOPI-Override": "LOCK", "X-WOPI-Lock": "editor-lock"}, "").StatusCode
	case wopiclient.OpRefreshLock:
		return f.call(http.MethodPost, base+q, map[string]string{"X-WOPI-Override": "REFRESH_LOCK", "X-WOPI-Lock": "editor-lock"}, "").StatusCode
	case wopiclient.OpUnlock:
		return f.call(http.MethodPost, base+q, map[string]string{"X-WOPI-Override": "UNLOCK", "X-WOPI-Lock": "editor-lock"}, "").StatusCode
	case wopiclient.OpGetLock:
		return f.call(http.MethodPost, base+q, map[string]string{"X-WOPI-Override": "GET_LOCK"}, "").StatusCode
	case wopiclient.OpUnlockAndRelock:
		return f.call(http.MethodPost, base+q, map[string]string{"X-WOPI-Override": "LOCK", "X-WOPI-Lock": "next-lock", "X-WOPI-OldLock": "editor-lock"}, "").StatusCode
	}
	f.t.Fatalf("unknown operation %q", op)
	return 0
}

func TestFailNextAnswersTheStatusForTheNextCallsOnly(t *testing.T) {
	f := newFixture(t)
	for _, op := range []string{
		wopiclient.OpCheckFileInfo, wopiclient.OpGetFile, wopiclient.OpPutFile,
		wopiclient.OpLock, wopiclient.OpRefreshLock, wopiclient.OpUnlock, wopiclient.OpGetLock, wopiclient.OpUnlockAndRelock,
	} {
		t.Run(op, func(t *testing.T) {
			f.host.FailNext(op, "", http.StatusServiceUnavailable, 2)
			for range 2 {
				if got := f.wopi(op, "", nil, "x"); got != http.StatusServiceUnavailable {
					t.Fatalf("status = %d, want 503", got)
				}
			}
			if got := f.wopi(op, "", nil, "x"); got == http.StatusServiceUnavailable {
				t.Fatal("the third call still answers 503")
			}
		})
	}
	if _, ok := f.host.WOPI().Content(FileID); !ok {
		t.Fatal("the file is missing")
	}

	// A rule names one file, or each file; a count of 0 removes the rules of one operation and one file only.
	f.host.FailNext(wopiclient.OpGetFile, "f-other", http.StatusServiceUnavailable, 1)
	if got := f.wopi(wopiclient.OpGetFile, "", nil, ""); got != http.StatusOK {
		t.Fatalf("a rule of another file answered %d, want 200", got)
	}
	f.host.FailNext(wopiclient.OpGetFile, "", http.StatusServiceUnavailable, 5)
	f.host.FailNext(wopiclient.OpGetFile, FileID, http.StatusNotFound, 1)
	f.host.FailNext(wopiclient.OpCheckFileInfo, "", http.StatusBadGateway, 5)
	f.host.FailNext(wopiclient.OpGetFile, "", 0, 0)
	if got := f.wopi(wopiclient.OpGetFile, "", nil, ""); got != http.StatusNotFound {
		t.Fatalf("GetFile after the removal of the rule for each file: status = %d, want the 404 of the rule of the file", got)
	}
	if got := f.wopi(wopiclient.OpCheckFileInfo, "", nil, ""); got != http.StatusBadGateway {
		t.Fatalf("CheckFileInfo: status = %d, want its rule to stay", got)
	}

	// A call with no override "PUT" is no PutFile: the rule of PutFile does not take it.
	f.host.Reset()
	f.host.FailNext(wopiclient.OpPutFile, "", http.StatusServiceUnavailable, 1)
	res := f.call(http.MethodPost, BasePath+"/"+FileID+"/contents?access_token="+f.token, nil, "x")
	if res.StatusCode == http.StatusServiceUnavailable {
		t.Fatal("a contents POST with no override took the rule of PutFile")
	}
	if got := f.wopi(wopiclient.OpPutFile, "", nil, "x"); got != http.StatusServiceUnavailable {
		t.Fatalf("PutFile status = %d, want the rule of PutFile", got)
	}
}

func TestFailedCallHasNoEffectOnTheFile(t *testing.T) {
	f := newFixture(t)
	f.host.FailNext(wopiclient.OpPutFile, "", http.StatusInternalServerError, 1)
	f.wopi(wopiclient.OpPutFile, "", nil, "lost")
	if got, _ := f.host.WOPI().Content(FileID); len(got) != 0 {
		t.Fatalf("the file holds %q after a failed PutFile", got)
	}
	f.host.FailNext(wopiclient.OpPutFile, "", 0, 0)
	if got := f.wopi(wopiclient.OpPutFile, "", nil, "kept"); got != http.StatusOK {
		t.Fatalf("PutFile status = %d, want 200", got)
	}
}

func TestCallsCountEachOperationAndReset(t *testing.T) {
	f := newFixture(t)
	f.host.FailNext(wopiclient.OpGetFile, "", http.StatusNotFound, 1)
	f.wopi(wopiclient.OpCheckFileInfo, "", nil, "")
	f.wopi(wopiclient.OpGetFile, "", nil, "")
	f.wopi(wopiclient.OpGetFile, "", nil, "")
	f.wopi(wopiclient.OpGetLock, "", nil, "")
	got := f.host.Calls(FileID)
	if got[wopiclient.OpCheckFileInfo] != 1 || got[wopiclient.OpGetFile] != 2 || got[wopiclient.OpPutFile] != 0 || got[wopiclient.OpGetLock] != 1 {
		t.Fatalf("calls = %v", got)
	}
	f.call(http.MethodGet, BasePath+"/other-file?access_token=x", nil, "")
	if all, own := f.host.Calls("")[wopiclient.OpCheckFileInfo], f.host.Calls(FileID)[wopiclient.OpCheckFileInfo]; all != 2 || own != 1 {
		t.Fatalf("CheckFileInfo calls of all files = %d, of %s = %d, want 2 and 1", all, FileID, own)
	}
	f.host.ResetCalls(FileID)
	if all := f.host.Calls("")[wopiclient.OpCheckFileInfo]; all != 1 {
		t.Fatalf("CheckFileInfo calls after the reset of one file = %d, want the 1 of the other file", all)
	}
	f.host.ResetCalls("")
	if got := f.host.Calls(""); got[wopiclient.OpGetFile] != 0 {
		t.Fatalf("calls after reset = %v", got)
	}
}

func TestDelayWaitsBeforeTheCall(t *testing.T) {
	f := newFixture(t)
	f.host.Delay(wopiclient.OpCheckFileInfo, "", 150*time.Millisecond)
	start := time.Now()
	f.wopi(wopiclient.OpCheckFileInfo, "", nil, "")
	if took := time.Since(start); took < 150*time.Millisecond {
		t.Fatalf("the call took %v, want at least 150 ms", took)
	}
	f.host.Delay(wopiclient.OpCheckFileInfo, "", 0)
	start = time.Now()
	f.wopi(wopiclient.OpCheckFileInfo, "", nil, "")
	if took := time.Since(start); took > 100*time.Millisecond {
		t.Fatalf("the call took %v after the delay was removed", took)
	}
}

func TestForeignLockAndLockExpiry(t *testing.T) {
	f := newFixture(t)
	if got := f.wopi(wopiclient.OpLock, "", nil, ""); got != http.StatusOK {
		t.Fatalf("Lock status = %d, want 200", got)
	}
	if f.host.SetForeignLock("missing", "") || f.host.ExpireLock("missing") {
		t.Fatal("SetForeignLock or ExpireLock accepted a file that does not exist")
	}
	if !f.host.SetForeignLock(FileID, "") {
		t.Fatal("SetForeignLock failed")
	}
	if lock, _ := f.host.WOPI().Lock(FileID); lock != "foreign-editor-lock" {
		t.Fatalf("lock = %q, want the foreign value", lock)
	}
	if got := f.wopi(wopiclient.OpRefreshLock, "", nil, ""); got != http.StatusConflict {
		t.Fatalf("RefreshLock status = %d, want 409", got)
	}
	if !f.host.ExpireLock(FileID) {
		t.Fatal("ExpireLock failed")
	}
	if lock, _ := f.host.WOPI().Lock(FileID); lock != "" {
		t.Fatalf("lock after expiry = %q, want none", lock)
	}
	if got := f.wopi(wopiclient.OpRefreshLock, "", nil, ""); got != http.StatusConflict {
		t.Fatalf("RefreshLock on an expired lock: status = %d, want 409", got)
	}
}

func TestCanWriteOffAnswers401ToWriteCalls(t *testing.T) {
	f := newFixture(t)
	f.host.SetCanWrite(FileID, false, true)
	for _, op := range []string{wopiclient.OpPutFile, wopiclient.OpLock, wopiclient.OpRefreshLock, wopiclient.OpUnlock, wopiclient.OpGetLock, wopiclient.OpUnlockAndRelock} {
		if got := f.wopi(op, "", nil, "x"); got != http.StatusUnauthorized {
			t.Fatalf("%s status = %d, want 401", op, got)
		}
	}
	for _, op := range []string{wopiclient.OpCheckFileInfo, wopiclient.OpGetFile} {
		if got := f.wopi(op, "", nil, ""); got != http.StatusOK {
			t.Fatalf("%s status = %d, want 200", op, got)
		}
	}
	read := func() wopiclient.FileInfo {
		res := f.call(http.MethodGet, BasePath+"/"+FileID+"?access_token="+f.token, nil, "")
		var info wopiclient.FileInfo
		if err := json.NewDecoder(res.Body).Decode(&info); err != nil {
			t.Fatal(err)
		}
		return info
	}
	if !read().UserCanWrite {
		t.Fatal("reported mode: CheckFileInfo must keep UserCanWrite true")
	}
	f.host.SetCanWrite(FileID, false, false)
	if info := read(); info.UserCanWrite || !info.ReadOnly {
		t.Fatalf("CheckFileInfo = %+v, want UserCanWrite false", info)
	}
	if got := f.wopi(wopiclient.OpCheckFileInfo, "unknown-token", nil, ""); got != http.StatusForbidden {
		t.Fatalf("CheckFileInfo with a bad token while the write access is off: status = %d, want 403", got)
	}
	f.host.SetCanWrite(FileID, true, false)
	if got := f.wopi(wopiclient.OpLock, "", nil, ""); got != http.StatusOK {
		t.Fatalf("Lock after the write access came back: status = %d, want 200", got)
	}
}

func TestExpireTokenAnswers403(t *testing.T) {
	f := newFixture(t)
	other := f.host.mint("alice", FileID)
	f.host.ExpireToken(f.token)
	if got := f.wopi(wopiclient.OpCheckFileInfo, "", nil, ""); got != http.StatusForbidden {
		t.Fatalf("expired token: status = %d, want 403", got)
	}
	if got := f.wopi(wopiclient.OpCheckFileInfo, other, nil, ""); got != http.StatusOK {
		t.Fatalf("other token: status = %d, want 200", got)
	}
	f.host.ExpireAllTokens()
	if got := f.wopi(wopiclient.OpCheckFileInfo, other, nil, ""); got != http.StatusForbidden {
		t.Fatalf("after ExpireAllTokens: status = %d, want 403", got)
	}
}

func TestKnobEndpoints(t *testing.T) {
	f := newFixture(t)
	post := func(path string) int { return f.call(http.MethodPost, path, nil, "").StatusCode }

	if got := post("/fakewopi/_fail?op=GetFile&status=404&count=1"); got != http.StatusNoContent {
		t.Fatalf("_fail status = %d", got)
	}
	if got := f.wopi(wopiclient.OpGetFile, "", nil, ""); got != http.StatusNotFound {
		t.Fatalf("GetFile status = %d, want 404", got)
	}
	for _, bad := range []string{"/fakewopi/_fail?op=Nope&status=404", "/fakewopi/_fail?op=GetFile&status=200", "/fakewopi/_delay?op=PutFile&ms=-1", "/fakewopi/_expire-token"} {
		if got := post(bad); got != http.StatusBadRequest {
			t.Fatalf("POST %s status = %d, want 400", bad, got)
		}
	}
	checkLockEndpoints(t, f, post)
	if got := post("/fakewopi/_can-write?value=0&reported=1"); got != http.StatusNoContent {
		t.Fatalf("_can-write status = %d", got)
	}
	checkCanWriteEndpoint(t, f, post)
	if got := f.wopi(wopiclient.OpLock, "", nil, ""); got != http.StatusUnauthorized {
		t.Fatalf("Lock status = %d, want 401", got)
	}
	f.host.FailNext(wopiclient.OpGetFile, "", http.StatusBadGateway, 3)
	if got := post("/fakewopi/_reset"); got != http.StatusNoContent {
		t.Fatalf("_reset status = %d", got)
	}
	if got := f.wopi(wopiclient.OpGetFile, "", nil, ""); got != http.StatusOK {
		t.Fatalf("GetFile after _reset: status = %d, want 200: _reset must remove each failure rule", got)
	}
	if got := f.wopi(wopiclient.OpLock, "", nil, ""); got != http.StatusOK {
		t.Fatalf("Lock after _reset: status = %d, want 200", got)
	}
	checkCallsEndpoints(t, f)
	checkFailAndDelayEndpoints(t, f, post)
	checkFileAndTokenEndpoints(t, f, post)
}

func checkFailAndDelayEndpoints(t *testing.T, f *fixture, post func(string) int) {
	t.Helper()
	for path, want := range map[string]int{
		"/fakewopi/_fail?op=GetFile&status=399":            http.StatusBadRequest,
		"/fakewopi/_fail?op=GetFile&status=600":            http.StatusBadRequest,
		"/fakewopi/_fail?op=GetFile&status=500&count=-1":   http.StatusBadRequest,
		"/fakewopi/_delay?op=PutFile&ms=60001":             http.StatusBadRequest,
		"/fakewopi/_fail?op=GetFile&status=400":            http.StatusNoContent,
		"/fakewopi/_fail?op=GetFile&status=599&count=0":    http.StatusNoContent,
		"/fakewopi/_delay?op=PutFile&ms=60000":             http.StatusNoContent,
		"/fakewopi/_delay?op=PutFile&ms=0":                 http.StatusNoContent,
		"/fakewopi/_fail?op=GetFile&status=503&file=a.md":  http.StatusNoContent,
		"/fakewopi/_fail?op=GetFile&status=503&file=a.pdf": http.StatusBadRequest,
	} {
		if got := post(path); got != want {
			t.Fatalf("POST %s status = %d, want %d", path, got, want)
		}
	}
	f.host.Reset()
	post("/fakewopi/_fail?op=GetFile&status=404")
	if a, b := f.wopi(wopiclient.OpGetFile, "", nil, ""), f.wopi(wopiclient.OpGetFile, "", nil, ""); a != http.StatusNotFound || b != http.StatusOK {
		t.Fatalf("a _fail with no count: statuses %d then %d, want 404 then 200", a, b)
	}
	post("/fakewopi/_delay?op=CheckFileInfo&ms=100")
	start := time.Now()
	f.wopi(wopiclient.OpCheckFileInfo, "", nil, "")
	if took := time.Since(start); took < 80*time.Millisecond {
		t.Fatalf("the call took %v after _delay ms=100, want at least 80 ms", took)
	}
}

func checkFileAndTokenEndpoints(t *testing.T, f *fixture, post func(string) int) {
	t.Helper()
	put := f.call(http.MethodPut, "/fakewopi/_file?file=a-b.md", nil, "abc")
	var stats struct{ Size int }
	if err := json.NewDecoder(put.Body).Decode(&stats); err != nil || put.StatusCode != http.StatusOK || stats.Size != 3 {
		t.Fatalf("PUT _file: status %d, size %d, error %v", put.StatusCode, stats.Size, err)
	}
	if got := put.Header.Get("Content-Type"); got != "application/json" {
		t.Fatalf("PUT _file Content-Type = %q", got)
	}
	get := f.call(http.MethodGet, "/fakewopi/_file?file=a-b.md", nil, "")
	if data, _ := io.ReadAll(get.Body); string(data) != "abc" || get.Header.Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("GET _file = %q (%s), want abc", data, get.Header.Get("Content-Type"))
	}
	if state := f.call(http.MethodGet, "/fakewopi/_state?file=a-b.md", nil, ""); state.StatusCode != http.StatusOK {
		t.Fatalf("GET _state status = %d", state.StatusCode)
	}
	if state := f.call(http.MethodGet, "/fakewopi/_state?file=missing.md", nil, ""); state.StatusCode != http.StatusNotFound {
		t.Fatalf("GET _state of an unknown file: status = %d, want 404", state.StatusCode)
	}
	if got := post("/fakewopi/_expire-token?token=" + f.token); got != http.StatusNoContent {
		t.Fatalf("_expire-token status = %d", got)
	}
	if got := f.wopi(wopiclient.OpCheckFileInfo, "", nil, ""); got != http.StatusForbidden {
		t.Fatalf("CheckFileInfo with an expired token: status = %d, want 403", got)
	}
	fresh := f.host.mint("alice", FileID)
	if got := post("/fakewopi/_expire-token?all=1"); got != http.StatusNoContent {
		t.Fatalf("_expire-token all status = %d", got)
	}
	if got := f.wopi(wopiclient.OpCheckFileInfo, fresh, nil, ""); got != http.StatusForbidden {
		t.Fatalf("CheckFileInfo with a token expired by all=1: status = %d, want 403", got)
	}
}

func TestLaunchFormPointsToTheEditorGiven(t *testing.T) {
	f := newFixture(t)
	res := f.call(http.MethodGet, "/fakewopi/launch?user=alice&editor=http://127.0.0.1:4000", nil, "")
	body, _ := io.ReadAll(res.Body)
	if !strings.Contains(string(body), `action="http://127.0.0.1:4000/launch?WOPISrc=`) {
		t.Fatalf("launch form = %s", body)
	}
	if got := f.call(http.MethodGet, "/fakewopi/launch?user=alice&editor=http://example.org", nil, "").StatusCode; got != http.StatusBadRequest {
		t.Fatalf("a foreign editor URL: status = %d, want 400", got)
	}
	res = f.call(http.MethodGet, "/fakewopi/launch?user=alice", nil, "")
	body, _ = io.ReadAll(res.Body)
	if !strings.Contains(string(body), `action="/launch?WOPISrc=`) {
		t.Fatalf("launch form with no editor = %s", body)
	}
	if got := res.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("launch Cache-Control = %q, want no-store", got)
	}

	checkLaunchToken(t, f)
	res = f.call(http.MethodGet, "/fakewopi/launch?user=carol", nil, "")
	body, _ = io.ReadAll(res.Body)
	token := regexp.MustCompile(`name="access_token" value="([^"]+)"`).FindStringSubmatch(string(body))
	if token == nil {
		t.Fatalf("launch of carol: no token in %s", body)
	}
	var fileInfo wopiclient.FileInfo
	info := f.call(http.MethodGet, BasePath+"/"+FileID+"?access_token="+token[1], nil, "")
	if err := json.NewDecoder(info.Body).Decode(&fileInfo); err != nil || fileInfo.UserID != "carol" || !fileInfo.UserCanWrite {
		t.Fatalf("CheckFileInfo with the token of carol: %+v, %v, want the writer carol", fileInfo, err)
	}
	checkLaunchRefusals(t, f)
	if BasePath != "/fakewopi/files" || FileID != "f-local" || FileName != "f-local.md" || TokenTTL != 10*time.Hour {
		t.Fatalf("BasePath, FileID, FileName, TokenTTL = %q, %q, %q, %v, want the values the browser tests use", BasePath, FileID, FileName, TokenTTL)
	}
}

func checkCanWriteEndpoint(t *testing.T, f *fixture, post func(string) int) {
	t.Helper()
	canWrite := func() bool {
		var info wopiclient.FileInfo
		res := f.call(http.MethodGet, BasePath+"/"+FileID+"?access_token="+f.token, nil, "")
		if err := json.NewDecoder(res.Body).Decode(&info); err != nil {
			t.Fatal(err)
		}
		return info.UserCanWrite
	}
	if !canWrite() {
		t.Fatal("_can-write with reported=1: CheckFileInfo must keep UserCanWrite true")
	}
	if got := post("/fakewopi/_can-write?value=0&reported=0"); got != http.StatusNoContent || canWrite() {
		t.Fatalf("_can-write with reported=0: status = %d, UserCanWrite = %v, want it to report false", got, canWrite())
	}
}

func checkLaunchToken(t *testing.T, f *fixture) {
	t.Helper()
	before := time.Now()
	res := f.call(http.MethodGet, "/fakewopi/launch?user=bob&file=a-b.md&editor=http://127.0.0.1:4000/&ttl=5", nil, "")
	body, _ := io.ReadAll(res.Body)
	form := string(body)
	if !strings.Contains(form, `action="http://127.0.0.1:4000/launch?WOPISrc=http%3A%2F%2F127.0.0.1%3A9%2Ffakewopi%2Ffiles%2Fa-b-md"`) {
		t.Fatalf("launch form = %s", form)
	}
	ttl := regexp.MustCompile(`name="access_token_ttl" value="(\d+)"`).FindStringSubmatch(form)
	token := regexp.MustCompile(`name="access_token" value="([^"]+)"`).FindStringSubmatch(form)
	if ttl == nil || token == nil {
		t.Fatalf("launch form has no token or ttl: %s", form)
	}
	if millis, _ := strconv.ParseInt(ttl[1], 10, 64); millis < before.Add(4*time.Second).UnixMilli() || millis > time.Now().Add(6*time.Second).UnixMilli() {
		t.Fatalf("access_token_ttl = %d, want about 5 s from now in milliseconds", millis)
	}
	info := f.call(http.MethodGet, BasePath+"/a-b-md?access_token="+token[1], nil, "")
	var fileInfo wopiclient.FileInfo
	if err := json.NewDecoder(info.Body).Decode(&fileInfo); err != nil || fileInfo.UserID != "bob" || fileInfo.UserCanWrite || fileInfo.BaseFileName != "a-b.md" {
		t.Fatalf("CheckFileInfo with the launch token: %+v, %v, want the reader bob and a-b.md", fileInfo, err)
	}
}

func checkLaunchRefusals(t *testing.T, f *fixture) {
	t.Helper()
	long := strings.Repeat("a", 49) + ".md"
	for _, bad := range []string{"user=mallory", "user=alice&ttl=0", "user=alice&ttl=-1", "user=alice&ttl=x", "user=alice&file=" + long, "user=alice&file=a.pdf", "user=alice&file=a%20b.md"} {
		if got := f.call(http.MethodGet, "/fakewopi/launch?"+bad, nil, "").StatusCode; got != http.StatusBadRequest {
			t.Fatalf("launch with %s: status = %d, want 400", bad, got)
		}
	}
	if got := f.call(http.MethodGet, "/fakewopi/launch?user=alice&file="+strings.Repeat("a", 48)+".md", nil, "").StatusCode; got != http.StatusOK {
		t.Fatalf("launch with a 48-character name: status = %d, want 200", got)
	}
	f.host.wopi.AddFile("dup-md", "dup.md", "alice", nil)
	if got := f.call(http.MethodGet, "/fakewopi/launch?user=alice&file=dup.txt", nil, "").StatusCode; got != http.StatusOK {
		t.Fatalf("launch of dup.txt: status = %d, want 200: another extension is another id", got)
	}
	if got := f.call(http.MethodGet, "/fakewopi/launch?user=alice&file=dup.md", nil, "").StatusCode; got != http.StatusOK {
		t.Fatalf("launch of dup.md: status = %d, want 200", got)
	}
	f.host.wopi.AddFile("clash-md", "other.md", "alice", nil)
	if got := f.call(http.MethodGet, "/fakewopi/launch?user=alice&file=clash.md", nil, "").StatusCode; got != http.StatusConflict {
		t.Fatalf("launch of a name whose id names another file: status = %d, want 409", got)
	}
}

func checkLockEndpoints(t *testing.T, f *fixture, post func(string) int) {
	t.Helper()
	if got := post("/fakewopi/_lock?value=other-lock"); got != http.StatusNoContent {
		t.Fatalf("POST _lock status = %d", got)
	}
	res := f.call(http.MethodGet, "/fakewopi/_lock", nil, "")
	body, _ := io.ReadAll(res.Body)
	if !strings.Contains(string(body), "other-lock") {
		t.Fatalf("GET _lock = %s", body)
	}
	if got := f.call(http.MethodDelete, "/fakewopi/_lock", nil, "").StatusCode; got != http.StatusNoContent {
		t.Fatalf("DELETE _lock status = %d", got)
	}
	if lock, _ := f.host.WOPI().Lock(FileID); lock != "" {
		t.Fatalf("lock = %q after DELETE _lock", lock)
	}
}

func checkCallsEndpoints(t *testing.T, f *fixture) {
	t.Helper()
	res := f.call(http.MethodGet, "/fakewopi/_calls?file=f-local.md", nil, "")
	var calls map[string]int
	if err := json.NewDecoder(res.Body).Decode(&calls); err != nil || calls[wopiclient.OpLock] != 1 {
		t.Fatalf("GET _calls = %v, %v", calls, err)
	}
	if got := f.call(http.MethodDelete, "/fakewopi/_calls?file=f-local.md", nil, "").StatusCode; got != http.StatusNoContent {
		t.Fatalf("DELETE _calls status = %d", got)
	}
	if got := f.host.Calls(FileID)[wopiclient.OpLock]; got != 0 {
		t.Fatalf("Lock calls after DELETE _calls = %d, want 0", got)
	}
}
