package fileapi_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/session"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

const testSecret = "a test secret with enough entropy"

func testSessions(t *testing.T) *session.Manager {
	t.Helper()
	m, err := session.New([]byte(testSecret))
	if err != nil {
		t.Fatalf("session.New() error = %v", err)
	}
	return m
}

func mintToken(t *testing.T, m *session.Manager, p session.MintParams) string {
	t.Helper()
	if p.ExpiresAt.IsZero() {
		p.ExpiresAt = time.Now().Add(time.Hour)
	}
	raw, err := m.Mint(p)
	if err != nil {
		t.Fatalf("Mint() error = %v", err)
	}
	return raw
}

// stubGetFile is a GetFileer that returns a fixed body or a fixed error,
// and records the src/token/maxExpectedSize it was called with.
type stubGetFile struct {
	body       string
	err        error
	gotSrc     string
	gotTok     string
	gotMaxSize int64
	nCalled    int
}

func (s *stubGetFile) GetFile(_ context.Context, src, token string, maxExpectedSize ...int64) (io.ReadCloser, string, error) {
	s.nCalled++
	s.gotSrc, s.gotTok = src, token
	if len(maxExpectedSize) > 0 {
		s.gotMaxSize = maxExpectedSize[0]
	}
	if s.err != nil {
		return nil, "", s.err
	}
	return io.NopCloser(strings.NewReader(s.body)), "etag-1", nil
}

// identityWrap stands in for internal/peers' Cluster.Middleware: every
// test here runs a single Handler with no multi-replica routing.
func identityWrap(h http.Handler) http.Handler { return h }

func newRequest(method, target, body, bearer string) *http.Request {
	var r *http.Request
	if body != "" {
		r = httptest.NewRequest(method, target, strings.NewReader(body))
	} else {
		r = httptest.NewRequest(method, target, nil)
	}
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	return r
}

func TestGetFileServesStoreHitWithoutCallingWOPI(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	const wopiSrc = "https://drive.example/files/file-1"
	if err := store.PutDocument(wopiSrc, []byte("# Title\n"), fileapi.DocumentMeta{UpdatedAt: time.Now()}); err != nil {
		t.Fatalf("PutDocument() error = %v", err)
	}
	getFile := &stubGetFile{}
	h := fileapi.New(sessions, getFile, store, 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-1", WOPISrc: wopiSrc, CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", token))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/octet-stream" {
		t.Errorf("Content-Type = %q, want application/octet-stream", ct)
	}
	if cto := rec.Header().Get("X-Content-Type-Options"); cto != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", cto)
	}
	if rec.Body.String() != "# Title\n" {
		t.Errorf("body = %q", rec.Body.String())
	}
	if getFile.nCalled != 0 {
		t.Errorf("GetFile called %d times, want 0 on a store hit", getFile.nCalled)
	}
}

// TestGetFileKeysStoreByFullWOPISrcNotBareFileID checks that two WOPI
// hosts (or two tenants) that happen to mint the same trailing file id
// must not collide in RoomStore. A store keyed on the bare file id would
// let a session launched against one WOPISrc read another WOPISrc's
// stored document.
func TestGetFileKeysStoreByFullWOPISrcNotBareFileID(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	getFile := &stubGetFile{body: `{"from":"drive"}`}
	h := fileapi.New(sessions, getFile, store, 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	const uuid = "3fa85f64-5717-4562-b3fc-2c963f66afa6"
	victimSrc := "https://victim.example/api/v1.0/wopi/files/" + uuid
	attackerSrc := "https://attacker.example/api/v1.0/wopi/files/" + uuid

	if err := store.PutDocument(victimSrc, []byte(`{"secret":"victim document"}`), fileapi.DocumentMeta{UpdatedAt: time.Now()}); err != nil {
		t.Fatalf("PutDocument() error = %v", err)
	}

	attackerToken := mintToken(t, sessions, session.MintParams{
		FileID: uuid, WOPISrc: attackerSrc, AccessToken: "attacker-tok", CanWrite: true,
	})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", attackerToken))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}
	if rec.Body.String() == `{"secret":"victim document"}` {
		t.Fatal("a session for a different WOPISrc read the victim's stored document: store keys must be per-WOPISrc, never the bare file id")
	}
	if rec.Body.String() != `{"from":"drive"}` {
		t.Errorf("body = %q, want the WOPI fallback body (a genuine store miss for this WOPISrc)", rec.Body.String())
	}
}

func TestGetFileFallsBackToWOPIOnStoreMiss(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	getFile := &stubGetFile{body: `{"from":"drive"}`}
	h := fileapi.New(sessions, getFile, store, 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{
		FileID: "file-2", WOPISrc: "https://drive.example/files/file-2", AccessToken: "drive-tok", CanWrite: true,
	})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", token))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}
	if rec.Body.String() != `{"from":"drive"}` {
		t.Errorf("body = %q", rec.Body.String())
	}
	if getFile.nCalled != 1 {
		t.Errorf("GetFile called %d times, want 1 on a store miss", getFile.nCalled)
	}
	if getFile.gotSrc != "https://drive.example/files/file-2" || getFile.gotTok != "drive-tok" {
		t.Errorf("GetFile called with src=%q token=%q", getFile.gotSrc, getFile.gotTok)
	}
	if getFile.gotMaxSize != 1024 {
		t.Errorf("GetFile called with maxExpectedSize = %d, want 1024", getFile.gotMaxSize)
	}
}

// TestGetFileUpstreamOversizeDocumentReturns502 checks that a GetFile
// fallback body larger than the configured document limit must not be
// buffered in full and handed to the client; the read is bounded, and an
// overrun is a 502.
func TestGetFileUpstreamOversizeDocumentReturns502(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	getFile := &stubGetFile{body: strings.Repeat("x", 20)}
	h := fileapi.New(sessions, getFile, store, 8)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{
		FileID: "file-9", WOPISrc: "https://drive.example/files/file-9", CanWrite: true,
	})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", token))

	if rec.Code != http.StatusBadGateway {
		t.Errorf("status = %d, want 502", rec.Code)
	}
}

func TestGetFileUpstreamDocumentAtTheLimitIsServed(t *testing.T) {
	sessions := testSessions(t)
	h := fileapi.New(sessions, &stubGetFile{body: strings.Repeat("x", 8)}, newMemStore(), 8)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{
		FileID: "file-9", WOPISrc: "https://drive.example/files/file-9", CanWrite: true,
	})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", token))

	if rec.Code != http.StatusOK || rec.Body.Len() != 8 {
		t.Errorf("status = %d, body = %d bytes, want 200 and 8 bytes", rec.Code, rec.Body.Len())
	}
}

func TestGetFileWOPITokenRejectedReturns403(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	getFile := &stubGetFile{err: wopiclient.ErrTokenRejected{}}
	h := fileapi.New(sessions, getFile, store, 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-3", CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", token))

	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403", rec.Code)
	}
}

func TestGetFileWOPIOtherErrorReturns502(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	getFile := &stubGetFile{err: errors.New("boom")}
	h := fileapi.New(sessions, getFile, store, 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-3", CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", token))

	if rec.Code != http.StatusBadGateway {
		t.Errorf("status = %d, want 502", rec.Code)
	}
}

func TestGetFileMissingAuthReturns401(t *testing.T) {
	sessions := testSessions(t)
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", ""))

	if rec.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", rec.Code)
	}
}

func TestGetFileInvalidTokenReturns401(t *testing.T) {
	sessions := testSessions(t)
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", "not-a-real-jwt"))

	if rec.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", rec.Code)
	}
}

func TestGetFileExpiredTokenReturns401(t *testing.T) {
	sessions := testSessions(t)
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{
		FileID: "file-4", CanWrite: true, ExpiresAt: time.Now().Add(-time.Minute),
	})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", token))

	if rec.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", rec.Code)
	}
}

func TestPutFileStoresDocumentAndReturns204(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	h := fileapi.New(sessions, &stubGetFile{}, store, 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	const wopiSrc = "https://drive.example/files/file-5"
	token := mintToken(t, sessions, session.MintParams{FileID: "file-5", WOPISrc: wopiSrc, CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file", "# Other\n", token))

	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body: %s", rec.Code, rec.Body.String())
	}
	data, ok := store.GetDocument(wopiSrc)
	if !ok {
		t.Fatal("PutDocument did not persist the document")
	}
	if string(data) != "# Other\n" {
		t.Errorf("stored document = %q", data)
	}
}

func TestPutFileReadOnlySessionReturns403(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	h := fileapi.New(sessions, &stubGetFile{}, store, 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-6", CanWrite: false})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file", `{}`, token))

	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403", rec.Code)
	}
	if _, ok := store.GetDocument("file-6"); ok {
		t.Error("a rejected PUT must not reach the store")
	}
}

func TestPutFileOversizeDocumentReturns413(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	h := fileapi.New(sessions, &stubGetFile{}, store, 8)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-7", CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file", "123456789", token))

	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("status = %d, want 413", rec.Code)
	}
	if _, ok := store.GetDocument("file-7"); ok {
		t.Error("an oversize PUT must not reach the store")
	}
}

func TestPutFileAtExactLimitSucceeds(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	h := fileapi.New(sessions, &stubGetFile{}, store, 8)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-8", CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file", "12345678", token))

	if rec.Code != http.StatusNoContent {
		t.Errorf("status = %d, want 204; body: %s", rec.Code, rec.Body.String())
	}
}

func TestPutFileMissingAuthReturns401(t *testing.T) {
	sessions := testSessions(t)
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file", `{}`, ""))

	if rec.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", rec.Code)
	}
}

// stubConflictStore is a ConflictStore test double: conflict maps a
// wopiSrc to its scripted Conflict() answer, and every ResolveConflict
// call is recorded for assertions. resolveErr, when set, makes the next
// ResolveConflict call fail.
type stubConflictStore struct {
	conflict    map[string]bool
	saveStalled map[string]bool
	reason      map[string]string
	resolveErr  error
	resolveCall []resolveCall
	stateCalls  int
}

type resolveCall struct {
	wopiSrc   string
	overwrite bool
}

func newStubConflictStore() *stubConflictStore {
	return &stubConflictStore{conflict: map[string]bool{}, saveStalled: map[string]bool{}, reason: map[string]string{}}
}

func (s *stubConflictStore) ConflictState(wopiSrc string) (bool, bool, string) {
	s.stateCalls++
	return s.conflict[wopiSrc], s.saveStalled[wopiSrc], s.reason[wopiSrc]
}

func (s *stubConflictStore) ResolveConflict(wopiSrc string, overwrite bool) error {
	s.resolveCall = append(s.resolveCall, resolveCall{wopiSrc: wopiSrc, overwrite: overwrite})
	return s.resolveErr
}

func TestGetConflictReportsStoreState(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	const wopiSrc = "https://drive.example/files/file-conflict"
	conflicts := newStubConflictStore()
	conflicts.conflict[wopiSrc] = true
	conflicts.reason[wopiSrc] = "foreign-lock"
	h := fileapi.New(sessions, &stubGetFile{}, store, 1024, fileapi.WithConflictStore(conflicts))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-conflict", WOPISrc: wopiSrc, CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file/conflict", "", token))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}
	if got := strings.TrimSpace(rec.Body.String()); got != `{"inConflict":true,"saveStalled":false,"reason":"foreign-lock"}` {
		t.Errorf("body = %q, want {\"inConflict\":true,\"saveStalled\":false,\"reason\":\"foreign-lock\"}", got)
	}
}

func TestGetConflictReadsTheStateInOneCall(t *testing.T) {
	sessions := testSessions(t)
	const wopiSrc = "https://drive.example/files/file-conflict"
	conflicts := newStubConflictStore()
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024, fileapi.WithConflictStore(conflicts))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-conflict", WOPISrc: wopiSrc, CanWrite: true})
	mux.ServeHTTP(httptest.NewRecorder(), newRequest(http.MethodGet, "/api/file/conflict", "", token))

	if conflicts.stateCalls != 1 {
		t.Fatalf("ConflictState calls = %d, want 1: the three values must come from one state", conflicts.stateCalls)
	}
}

func TestGetConflictWithNoConflictStoreConfiguredAnswersFalse(t *testing.T) {
	sessions := testSessions(t)
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-x", CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file/conflict", "", token))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body.String())
	}
	if got := strings.TrimSpace(rec.Body.String()); got != `{"inConflict":false,"saveStalled":false,"reason":""}` {
		t.Errorf("body = %q, want {\"inConflict\":false,\"saveStalled\":false,\"reason\":\"\"}", got)
	}
}

func TestGetConflictMissingAuthReturns401(t *testing.T) {
	sessions := testSessions(t)
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file/conflict", "", ""))

	if rec.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", rec.Code)
	}
}

func TestResolveConflictOverwriteCallsStoreWithTrue(t *testing.T) {
	sessions := testSessions(t)
	const wopiSrc = "https://drive.example/files/file-resolve-1"
	conflicts := newStubConflictStore()
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024, fileapi.WithConflictStore(conflicts))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-resolve-1", WOPISrc: wopiSrc, CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPost, "/api/file/conflict/resolve", `{"overwrite":true}`, token))

	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body: %s", rec.Code, rec.Body.String())
	}
	if len(conflicts.resolveCall) != 1 || conflicts.resolveCall[0] != (resolveCall{wopiSrc: wopiSrc, overwrite: true}) {
		t.Fatalf("resolveCall = %+v, want one call with wopiSrc %q overwrite=true", conflicts.resolveCall, wopiSrc)
	}
}

func TestResolveConflictReloadCallsStoreWithFalse(t *testing.T) {
	sessions := testSessions(t)
	const wopiSrc = "https://drive.example/files/file-resolve-2"
	conflicts := newStubConflictStore()
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024, fileapi.WithConflictStore(conflicts))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-resolve-2", WOPISrc: wopiSrc, CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPost, "/api/file/conflict/resolve", `{"overwrite":false}`, token))

	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body: %s", rec.Code, rec.Body.String())
	}
	if len(conflicts.resolveCall) != 1 || conflicts.resolveCall[0] != (resolveCall{wopiSrc: wopiSrc, overwrite: false}) {
		t.Fatalf("resolveCall = %+v, want one call with wopiSrc %q overwrite=false", conflicts.resolveCall, wopiSrc)
	}
}

func TestResolveConflictReadOnlySessionReturns403(t *testing.T) {
	sessions := testSessions(t)
	conflicts := newStubConflictStore()
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024, fileapi.WithConflictStore(conflicts))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-resolve-3", CanWrite: false})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPost, "/api/file/conflict/resolve", `{"overwrite":true}`, token))

	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403", rec.Code)
	}
	if len(conflicts.resolveCall) != 0 {
		t.Error("a rejected resolve must not reach the store")
	}
}

func TestResolveConflictMissingAuthReturns401(t *testing.T) {
	sessions := testSessions(t)
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPost, "/api/file/conflict/resolve", `{"overwrite":true}`, ""))

	if rec.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", rec.Code)
	}
}

func TestResolveConflictMalformedBodyReturns400(t *testing.T) {
	sessions := testSessions(t)
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024, fileapi.WithConflictStore(newStubConflictStore()))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-resolve-4", CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPost, "/api/file/conflict/resolve", `not json`, token))

	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

func TestResolveConflictStoreErrorReturns500(t *testing.T) {
	sessions := testSessions(t)
	conflicts := newStubConflictStore()
	conflicts.resolveErr = errors.New("boom")
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024, fileapi.WithConflictStore(conflicts))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-resolve-5", CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPost, "/api/file/conflict/resolve", `{"overwrite":true}`, token))

	if rec.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", rec.Code)
	}
}

// stubObserver records every Claims Observe receives.
type stubObserver struct {
	observed []session.Claims
}

func (o *stubObserver) Observe(claims session.Claims) {
	o.observed = append(o.observed, claims)
}

// TestObserverSeesEveryAuthenticatedRequest checks that the configured
// Observer, when set, is notified on both GET and PUT, and not at all on
// a request that never authenticates.
func TestObserverSeesEveryAuthenticatedRequest(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	observer := &stubObserver{}
	h := fileapi.New(sessions, &stubGetFile{body: `{}`}, store, 1024, fileapi.WithObserver(observer))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	const wopiSrc = "https://drive.example/files/file-9"
	token := mintToken(t, sessions, session.MintParams{
		FileID: "file-9", WOPISrc: wopiSrc, UserID: "alice", AccessToken: "tok", CanWrite: true,
	})

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", token))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d, want 200", rec.Code)
	}

	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file", "# Title\n", token))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PUT status = %d, want 204", rec.Code)
	}

	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", "not-a-real-token"))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET status = %d, want 401", rec.Code)
	}

	if len(observer.observed) != 2 {
		t.Fatalf("Observe called %d times, want 2 (one per authenticated request)", len(observer.observed))
	}
	for i, claims := range observer.observed {
		if claims.WOPISrc != wopiSrc || claims.UserID != "alice" {
			t.Errorf("observed[%d] = %+v, want WOPISrc %q and UserID alice", i, claims, wopiSrc)
		}
	}
}

// TestOwnershipCheckRejectsAllFourEndpoints checks the multi-replica
// invariant: a refused fileID gets 421 "wrong replica" on every endpoint,
// and the Observer never runs, since Observe would register the token
// into the room manager on a replica that must not own the room.
func TestOwnershipCheckRejectsAllFourEndpoints(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	observer := &stubObserver{}
	h := fileapi.New(sessions, &stubGetFile{body: `{}`}, store, 1024,
		fileapi.WithObserver(observer),
		fileapi.WithOwnershipCheck(func(_ string) bool { return false }))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{
		FileID: "file-not-owned", WOPISrc: "https://drive.example/files/file-not-owned",
		UserID: "alice", AccessToken: "tok", CanWrite: true,
	})

	requests := []*http.Request{
		newRequest(http.MethodGet, "/api/file", "", token),
		newRequest(http.MethodPut, "/api/file", "# Title\n", token),
		newRequest(http.MethodGet, "/api/file/conflict", "", token),
		newRequest(http.MethodPost, "/api/file/conflict/resolve", `{"overwrite":true}`, token),
	}
	for _, req := range requests {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusMisdirectedRequest {
			t.Errorf("%s %s: status = %d, want %d", req.Method, req.URL.Path, rec.Code, http.StatusMisdirectedRequest)
		}
		if !strings.Contains(rec.Body.String(), "wrong replica") {
			t.Errorf("%s %s: body = %q, want it to mention %q", req.Method, req.URL.Path, rec.Body.String(), "wrong replica")
		}
	}

	if len(observer.observed) != 0 {
		t.Errorf("Observe called %d times, want 0: a non-owner replica must never register the token", len(observer.observed))
	}
}

func TestPutFileEpochGuard(t *testing.T) {
	sessions := testSessions(t)
	const wopiSrc = "https://drive.example/files/file-g"
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: wopiSrc, CanWrite: true})
	reader := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: wopiSrc, CanWrite: false})

	const epoch = "0123456789abcdef0123456789abcdef"
	const otherEpoch = "ffffffffffffffffffffffffffffffff"
	live := true
	var askedFor string
	var askedPos uint64
	newMux := func(store *memStore) *http.ServeMux {
		h := fileapi.New(sessions, &stubGetFile{}, store, 1024,
			fileapi.WithEpochGuard(func(fileID string, req fileapi.PushRequest, fn fileapi.StoreFunc) fileapi.GuardResult {
				askedFor, askedPos = fileID, req.Pos
				if !live || req.Epoch != epoch {
					return fileapi.GuardStale
				}
				fn(1, "inst")
				return fileapi.GuardRan
			}))
		mux := http.NewServeMux()
		h.RegisterRoutes(mux, identityWrap)
		return mux
	}

	tests := []struct {
		name   string
		target string
		bearer string
		live   bool
		want   int
		stored bool
	}{
		{"matching epoch", "/api/file?epoch=" + epoch + "&pos=7&n=3", writer, true, http.StatusNoContent, true},
		{"absent epoch", "/api/file", writer, true, http.StatusBadRequest, false},
		{"empty epoch", "/api/file?pos=0&n=1&epoch=", writer, true, http.StatusBadRequest, false},
		{"not hexadecimal", "/api/file?pos=0&n=1&epoch=zz23456789abcdef0123456789abcdef", writer, true, http.StatusBadRequest, false},
		{"upper case", "/api/file?pos=0&n=1&epoch=" + strings.ToUpper(epoch), writer, true, http.StatusBadRequest, false},
		{"too short", "/api/file?pos=0&n=1&epoch=0123", writer, true, http.StatusBadRequest, false},
		{"too long", "/api/file?pos=0&n=1&epoch=" + epoch + "0", writer, true, http.StatusBadRequest, false},
		{"absent pos", "/api/file?epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"empty pos", "/api/file?pos=&n=1&epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"negative pos", "/api/file?pos=-1&n=1&epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"text pos", "/api/file?pos=abc&n=1&epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"pos above 2^53", "/api/file?pos=9007199254740992&n=1&epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"absent n", "/api/file?pos=0&epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"empty n", "/api/file?pos=0&n=&epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"text n", "/api/file?pos=0&n=x&epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"negative n", "/api/file?pos=0&n=-1&epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"n above 2^53", "/api/file?pos=0&n=9007199254740992&epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"exit 1", "/api/file?pos=0&n=1&exit=1&epoch=" + epoch, writer, true, http.StatusNoContent, true},
		{"exit 0", "/api/file?pos=0&n=1&exit=0&epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"exit true", "/api/file?pos=0&n=1&exit=true&epoch=" + epoch, writer, true, http.StatusBadRequest, false},
		{"largest pos", "/api/file?pos=9007199254740991&n=1&epoch=" + epoch, writer, true, http.StatusNoContent, true},
		{"old gen number", "/api/file?gen=7", writer, true, http.StatusBadRequest, false},
		{"other epoch", "/api/file?pos=0&n=1&epoch=" + otherEpoch, writer, true, http.StatusConflict, false},
		{"room not live", "/api/file?pos=0&n=1&epoch=" + epoch, writer, false, http.StatusConflict, false},
		{"reader is refused first", "/api/file", reader, true, http.StatusForbidden, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			store := newMemStore()
			live = tt.live
			askedFor, askedPos = "", 0
			rec := httptest.NewRecorder()
			newMux(store).ServeHTTP(rec, newRequest(http.MethodPut, tt.target, "# Doc\n", tt.bearer))
			if rec.Code != tt.want {
				t.Fatalf("status = %d, want %d; body: %s", rec.Code, tt.want, rec.Body.String())
			}
			if _, ok := store.GetDocument(wopiSrc); ok != tt.stored {
				t.Errorf("document stored = %v, want %v", ok, tt.stored)
			}
			if tt.want == http.StatusNoContent && askedFor != "file-g" {
				t.Errorf("epoch check asked for file %q, want file-g", askedFor)
			}
			if tt.name == "matching epoch" && askedPos != 7 {
				t.Errorf("the guard got pos %d, want 7", askedPos)
			}
		})
	}
}

func TestPutFileGivesTheGuardTheSessionTheCounterAndTheExitMark(t *testing.T) {
	sessions := testSessions(t)
	const wopiSrc = "https://drive.example/files/file-g"
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: wopiSrc, CanWrite: true})
	claims, err := sessions.Verify(writer)
	if err != nil {
		t.Fatal(err)
	}
	store := newMemStore()
	var got fileapi.PushRequest
	h := fileapi.New(sessions, &stubGetFile{}, store, 1024,
		fileapi.WithEpochGuard(func(_ string, req fileapi.PushRequest, _ fileapi.StoreFunc) fileapi.GuardResult {
			got = req
			return fileapi.GuardUnedited
		}))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file?pos=4&n=9&exit=1&epoch=0123456789abcdef0123456789abcdef", "# Late\n", writer))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", rec.Code)
	}
	if got.Pos != 4 || got.N != 9 || !got.Exit || got.Session == "" || got.Session != claims.ID {
		t.Fatalf("request = %+v, want pos 4, n 9, exit, and the jti", got)
	}
	if _, ok := store.GetDocument(wopiSrc); ok {
		t.Fatal("the store holds the document before Later ran")
	}
	if !got.Later(1, "inst") {
		t.Fatal("Later returned false")
	}
	if doc, ok := store.GetDocument(wopiSrc); !ok || string(doc) != "# Late\n" {
		t.Fatalf("after Later the store holds %q, %v", doc, ok)
	}
}

func TestPutFileAnswers202ForAnUneditedRoom(t *testing.T) {
	sessions := testSessions(t)
	const wopiSrc = "https://drive.example/files/file-g"
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: wopiSrc, CanWrite: true})
	store := newMemStore()
	h := fileapi.New(sessions, &stubGetFile{}, store, 1024,
		fileapi.WithEpochGuard(func(string, fileapi.PushRequest, fileapi.StoreFunc) fileapi.GuardResult { return fileapi.GuardUnedited }))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file?pos=0&n=1&epoch=0123456789abcdef0123456789abcdef", "# Doc\n", writer))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, want 202", rec.Code)
	}
	if _, ok := store.GetDocument(wopiSrc); ok {
		t.Error("the store holds a document that no edit produced")
	}
}

func TestGetFileIgnoresEpochGuard(t *testing.T) {
	sessions := testSessions(t)
	getFile := &stubGetFile{body: "host"}
	h := fileapi.New(sessions, getFile, newMemStore(), 1024,
		fileapi.WithEpochGuard(func(string, fileapi.PushRequest, fileapi.StoreFunc) fileapi.GuardResult { return fileapi.GuardStale }))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	token := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: "https://drive.example/files/file-g", CanWrite: true})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodGet, "/api/file", "", token))
	if rec.Code != http.StatusOK || rec.Body.String() != "host" {
		t.Fatalf("GET /api/file = %d %q, want 200 host", rec.Code, rec.Body.String())
	}
}

func TestPutFileStoresInsideTheGuard(t *testing.T) {
	sessions := testSessions(t)
	const wopiSrc = "https://drive.example/files/file-g"
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: wopiSrc, CanWrite: true})
	store := newMemStore()
	var storedInGuard, storedBeforeFn bool
	h := fileapi.New(sessions, &stubGetFile{}, store, 1024,
		fileapi.WithEpochGuard(func(_ string, _ fileapi.PushRequest, fn fileapi.StoreFunc) fileapi.GuardResult {
			_, storedBeforeFn = store.GetDocument(wopiSrc)
			fn(1, "inst")
			_, storedInGuard = store.GetDocument(wopiSrc)
			return fileapi.GuardRan
		}))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file?pos=0&n=1&epoch=0123456789abcdef0123456789abcdef", "# Doc\n", writer))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rec.Code)
	}
	if storedBeforeFn || !storedInGuard {
		t.Fatalf("stored before fn = %v, stored after fn inside the guard = %v; the store must run inside fn", storedBeforeFn, storedInGuard)
	}
}

type reloadingStore struct{ *memStore }

func (reloadingStore) PutDocument(string, []byte, fileapi.DocumentMeta) error {
	return fileapi.ErrReloading
}

func TestPutFileAnswers409WhileTheStoreReloads(t *testing.T) {
	sessions := testSessions(t)
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: "https://drive.example/files/file-g", CanWrite: true})
	h := fileapi.New(sessions, &stubGetFile{}, reloadingStore{newMemStore()}, 1024,
		fileapi.WithEpochGuard(func(_ string, _ fileapi.PushRequest, fn fileapi.StoreFunc) fileapi.GuardResult {
			fn(1, "inst")
			return fileapi.GuardRan
		}))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file?pos=0&n=1&epoch=0123456789abcdef0123456789abcdef", "# Doc\n", writer))
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409", rec.Code)
	}
}

func TestGetFileReportsTheHostVersionOnlyForAWriterAndOnlyOnAHostLoad(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	const wopiSrc = "https://drive.example/files/file-v"
	var versions []string
	h := fileapi.New(sessions, &stubGetFile{body: "x"}, store, 1024,
		fileapi.WithHostLoad(func(_ session.Claims, version string) { versions = append(versions, version) }))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-v", WOPISrc: wopiSrc, CanWrite: true})
	reader := mintToken(t, sessions, session.MintParams{FileID: "file-v", WOPISrc: wopiSrc, CanWrite: false})

	mux.ServeHTTP(httptest.NewRecorder(), newRequest(http.MethodGet, "/api/file", "", reader))
	if len(versions) != 0 {
		t.Fatalf("a reader load reported %v", versions)
	}
	mux.ServeHTTP(httptest.NewRecorder(), newRequest(http.MethodGet, "/api/file", "", writer))
	if len(versions) != 1 || versions[0] != "etag-1" {
		t.Fatalf("a writer load reported %v, want [etag-1]", versions)
	}
	if err := store.PutDocument(wopiSrc, []byte("doc"), fileapi.DocumentMeta{}); err != nil {
		t.Fatal(err)
	}
	mux.ServeHTTP(httptest.NewRecorder(), newRequest(http.MethodGet, "/api/file", "", writer))
	if len(versions) != 1 {
		t.Fatalf("a store hit reported %v", versions)
	}
}

func TestPutFileAnswers200ForAnOlderPosition(t *testing.T) {
	sessions := testSessions(t)
	const wopiSrc = "https://drive.example/files/file-g"
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: wopiSrc, CanWrite: true})
	store := newMemStore()
	h := fileapi.New(sessions, &stubGetFile{}, store, 1024,
		fileapi.WithEpochGuard(func(string, fileapi.PushRequest, fileapi.StoreFunc) fileapi.GuardResult { return fileapi.GuardOlder }))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file?pos=3&n=1&epoch=0123456789abcdef0123456789abcdef", "# Doc\n", writer))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if _, ok := store.GetDocument(wopiSrc); ok {
		t.Error("the store holds a document that an older push produced")
	}
}

func TestPutFileTellsTheGuardWhenTheStoreFails(t *testing.T) {
	sessions := testSessions(t)
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: "https://drive.example/files/file-g", CanWrite: true})
	var stored bool
	h := fileapi.New(sessions, &stubGetFile{}, reloadingStore{newMemStore()}, 1024,
		fileapi.WithEpochGuard(func(_ string, _ fileapi.PushRequest, fn fileapi.StoreFunc) fileapi.GuardResult {
			stored = fn(1, "inst")
			return fileapi.GuardRan
		}))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)
	mux.ServeHTTP(httptest.NewRecorder(), newRequest(http.MethodPut, "/api/file?pos=0&n=1&epoch=0123456789abcdef0123456789abcdef", "# Doc\n", writer))
	if stored {
		t.Fatal("fn returned true although the store refused the document")
	}
}

func TestGetFileReportsARetainedLoadOnlyForAWriter(t *testing.T) {
	sessions := testSessions(t)
	store := newMemStore()
	const wopiSrc = "https://drive.example/files/file-r"
	var users []string
	var hostLoads int
	h := fileapi.New(sessions, &stubGetFile{body: "x"}, store, 1024,
		fileapi.WithHostLoad(func(session.Claims, string) { hostLoads++ }),
		fileapi.WithRetainedLoad(func(c session.Claims) { users = append(users, c.UserID) }))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-r", WOPISrc: wopiSrc, UserID: "w", CanWrite: true})
	reader := mintToken(t, sessions, session.MintParams{FileID: "file-r", WOPISrc: wopiSrc, UserID: "r", CanWrite: false})

	mux.ServeHTTP(httptest.NewRecorder(), newRequest(http.MethodGet, "/api/file", "", writer))
	if len(users) != 0 || hostLoads != 1 {
		t.Fatalf("a host load reported a retained load %v, host loads %d", users, hostLoads)
	}
	if err := store.PutDocument(wopiSrc, []byte("doc"), fileapi.DocumentMeta{}); err != nil {
		t.Fatal(err)
	}
	mux.ServeHTTP(httptest.NewRecorder(), newRequest(http.MethodGet, "/api/file", "", reader))
	mux.ServeHTTP(httptest.NewRecorder(), newRequest(http.MethodGet, "/api/file", "", writer))
	if len(users) != 1 || users[0] != "w" || hostLoads != 1 {
		t.Fatalf("retained loads %v, host loads %d, want [w] and 1", users, hostLoads)
	}
}
