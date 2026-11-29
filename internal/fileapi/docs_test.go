package fileapi_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/session"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

const docsSrc = "https://drive.example/files/doc-1"

// stores is an AssetStores with one asset store for each WOPISrc.
type stores struct {
	mu    sync.Mutex
	m     map[string]*docsfile.Store
	added int
}

// AssetAdded makes stores an AssetNotifier. It counts the calls.
func (s *stores) AssetAdded(session.Claims) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.added++
}

func (s *stores) AssetStore(claims session.Claims) *docsfile.Store {
	if claims.Editor != editors.Docs {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.m == nil {
		s.m = map[string]*docsfile.Store{}
	}
	if s.m[claims.WOPISrc] == nil {
		s.m[claims.WOPISrc] = docsfile.NewStore()
	}
	return s.m[claims.WOPISrc]
}

type docsFixture struct {
	t        *testing.T
	sessions *session.Manager
	mux      *http.ServeMux
	getFile  *stubGetFile
	store    *memStore
	stores   *stores
	writer   string
	reader   string
	md       string
	loads    []string
	handler  *fileapi.Handler
}

func newDocsFixture(t *testing.T, host []byte, codec fileapi.DocsCodec, opts ...fileapi.Option) *docsFixture {
	t.Helper()
	f := &docsFixture{t: t, sessions: testSessions(t), getFile: &stubGetFile{body: string(host)}, store: newMemStore(), stores: &stores{}}
	opts = append(opts, fileapi.WithDocs(codec, f.stores), fileapi.WithHostLoad(func(_ session.Claims, version string) {
		f.loads = append(f.loads, version)
	}))
	h := fileapi.New(f.sessions, f.getFile, f.store, 1<<20, opts...)
	f.handler = h
	f.mux = http.NewServeMux()
	h.RegisterRoutes(f.mux, identityWrap)
	mint := func(user string, canWrite bool, editor string) string {
		return mintToken(t, f.sessions, session.MintParams{
			FileID: "doc-1", WOPISrc: docsSrc, UserID: user, AccessToken: "wopi-" + user, CanWrite: canWrite, Editor: editor,
		})
	}
	f.writer, f.reader, f.md = mint("alice", true, editors.Docs), mint("bob", false, editors.Docs), mint("carol", true, "md")
	return f
}

func defaultCodec() *docsfile.Codec { return docsfile.NewCodec(4<<20, 1<<20, 1<<10, 0) }

func (f *docsFixture) do(method, target, bearer string, body io.Reader) *httptest.ResponseRecorder {
	f.t.Helper()
	r := httptest.NewRequest(method, target, body)
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	f.mux.ServeHTTP(rec, r)
	return rec
}

func pngData(n int) []byte {
	return append([]byte("\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"), bytes.Repeat([]byte{byte(n)}, n)...)
}

func pngSized(w, h uint32) []byte {
	b := pngData(0)
	binary.BigEndian.PutUint32(b[16:], w)
	binary.BigEndian.PutUint32(b[20:], h)
	return b
}

func archiveOf(t *testing.T, doc string, assets ...[]byte) []byte {
	t.Helper()
	var as []docsfile.Asset
	for _, data := range assets {
		typ, _ := docsfile.Sniff(data)
		as = append(as, docsfile.Asset{ID: docsfile.AssetID(data), Ext: typ.Ext, Type: typ.Type, Data: data})
	}
	b, err := docsfile.Write([]byte(doc), as, docsfile.UniformLimits(1<<22))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

type codeBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func wantCode(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if rec.Code != status {
		t.Fatalf("status = %d, want %d; body: %s", rec.Code, status, rec.Body.String())
	}
	if code == "" {
		return
	}
	var b codeBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || b.Code != code {
		t.Fatalf("body = %s (%v), want code %q", rec.Body.String(), err, code)
	}
}

func TestDocsGetFileUnpacksTheHostFile(t *testing.T) {
	asset := pngData(10)
	doc := `{"format":1,"schema":1,"blocks":[{"url":"asset:` + docsfile.AssetID(asset) + `"}]}`
	f := newDocsFixture(t, archiveOf(t, doc, asset), defaultCodec())

	rec := f.do(http.MethodGet, "/api/file", f.writer, nil)
	wantCode(t, rec, http.StatusOK, "")
	if rec.Body.String() != doc {
		t.Fatalf("body = %q, want document.json", rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/octet-stream" {
		t.Errorf("Content-Type = %q", ct)
	}
	if f.getFile.gotMaxSize != 4<<20 || f.getFile.gotTok != "wopi-alice" {
		t.Errorf("GetFile got max size %d and token %q, want the host limit and the token of the caller", f.getFile.gotMaxSize, f.getFile.gotTok)
	}
	if len(f.loads) != 1 || f.loads[0] != "etag-1" {
		t.Errorf("host load hook calls = %v, want one with the host version", f.loads)
	}
	if _, ok := f.stores.AssetStore(session.Claims{WOPISrc: docsSrc, Editor: editors.Docs}).Get(docsfile.AssetID(asset)); !ok {
		t.Error("the asset is not in the store")
	}
}

func TestDocsGetFileReaderDoesNotMoveTheBase(t *testing.T) {
	f := newDocsFixture(t, archiveOf(t, `{"format":1}`), defaultCodec())
	wantCode(t, f.do(http.MethodGet, "/api/file", f.reader, nil), http.StatusOK, "")
	if len(f.loads) != 0 {
		t.Fatalf("host load hook calls = %v, want none for a reader", f.loads)
	}
}

func TestDocsGetFileZeroByteFileIsANewDocument(t *testing.T) {
	f := newDocsFixture(t, nil, defaultCodec())
	rec := f.do(http.MethodGet, "/api/file", f.writer, nil)
	wantCode(t, rec, http.StatusOK, "")
	if rec.Body.Len() != 0 {
		t.Fatalf("body = %q, want empty", rec.Body.String())
	}
	if len(f.loads) != 1 {
		t.Fatalf("host load hook calls = %v, want one", f.loads)
	}
	if !f.stores.AssetStore(session.Claims{WOPISrc: docsSrc, Editor: editors.Docs}).Loaded() {
		t.Error("the store is not marked as loaded")
	}
}

func TestDocsGetFileRefusesABadHostFile(t *testing.T) {
	cases := []struct {
		name string
		host []byte
		code string
	}{
		{"not an archive", []byte("# markdown\n"), "docs-invalid"},
		{"newer format", func() []byte {
			var buf bytes.Buffer
			zw := zip.NewWriter(&buf)
			w, _ := zw.Create("info.json")
			_, _ = w.Write([]byte(`{"format":3}`))
			_ = zw.Close()
			return buf.Bytes()
		}(), "docs-newer"},
		{"too many bytes", bytes.Repeat([]byte("x"), 4<<20+1), "docs-too-large"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newDocsFixture(t, tc.host, defaultCodec())
			rec := f.do(http.MethodGet, "/api/file", f.writer, nil)
			wantCode(t, rec, http.StatusUnprocessableEntity, tc.code)
			if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
				t.Errorf("Content-Type = %q, want application/json", ct)
			}
			if len(f.loads) != 0 {
				t.Errorf("host load hook calls = %v, want none", f.loads)
			}
			if _, ok := f.store.GetDocument(docsSrc); ok {
				t.Error("the room store holds a document")
			}
		})
	}
}

func TestDocsGetFileMapsHostErrors(t *testing.T) {
	f := newDocsFixture(t, nil, defaultCodec())
	f.getFile.err = wopiclient.ErrNotFound{}
	wantCode(t, f.do(http.MethodGet, "/api/file", f.writer, nil), http.StatusNotFound, "")
	f.getFile.err = wopiclient.ErrTokenRejected{}
	wantCode(t, f.do(http.MethodGet, "/api/file", f.writer, nil), http.StatusForbidden, "")
}

func TestDocsGetFileServesTheRetainedDocument(t *testing.T) {
	f := newDocsFixture(t, archiveOf(t, `{"format":1}`), defaultCodec())
	_ = f.store.PutDocument(docsSrc, []byte(`{"format":1,"retained":true}`), fileapi.DocumentMeta{})
	rec := f.do(http.MethodGet, "/api/file", f.writer, nil)
	if rec.Body.String() != `{"format":1,"retained":true}` || f.getFile.nCalled != 0 {
		t.Fatalf("body = %q, host calls = %d, want the retained document and no host call", rec.Body.String(), f.getFile.nCalled)
	}
}

func TestOtherEditorsKeepTheRawBytes(t *testing.T) {
	f := newDocsFixture(t, []byte("# markdown\n"), defaultCodec())
	rec := f.do(http.MethodGet, "/api/file", f.md, nil)
	if rec.Code != http.StatusOK || rec.Body.String() != "# markdown\n" {
		t.Fatalf("status %d, body %q, want the host bytes", rec.Code, rec.Body.String())
	}
	if f.getFile.gotMaxSize != 1<<20 {
		t.Errorf("GetFile max size = %d, want MaxDocumentBytes", f.getFile.gotMaxSize)
	}
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.md, bytes.NewReader(pngData(5))), http.StatusNotFound, "not-docs")
	wantCode(t, f.do(http.MethodGet, "/api/assets/"+strings.Repeat("a", 32), f.md, nil), http.StatusNotFound, "not-docs")
}

func TestAssetRoutesNeedAuthentication(t *testing.T) {
	f := newDocsFixture(t, nil, defaultCodec())
	for _, tc := range []struct{ method, target string }{
		{http.MethodPost, "/api/assets"},
		{http.MethodGet, "/api/assets/" + strings.Repeat("a", 32)},
		{http.MethodHead, "/api/assets/" + strings.Repeat("a", 32)},
	} {
		if rec := f.do(tc.method, tc.target, "", nil); rec.Code != http.StatusUnauthorized {
			t.Errorf("%s %s without a token: status %d, want 401", tc.method, tc.target, rec.Code)
		}
		if rec := f.do(tc.method, tc.target, "garbage", nil); rec.Code != http.StatusUnauthorized {
			t.Errorf("%s %s with a bad token: status %d, want 401", tc.method, tc.target, rec.Code)
		}
	}
	if f.getFile.nCalled != 0 {
		t.Fatalf("the host was called %d times without a valid session", f.getFile.nCalled)
	}
}

func TestAssetRoutesRefuseAReplicaThatDoesNotOwnTheFile(t *testing.T) {
	f := newDocsFixture(t, nil, defaultCodec(), fileapi.WithOwnershipCheck(func(string) bool { return false }))
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngData(5))), http.StatusMisdirectedRequest, "")
	wantCode(t, f.do(http.MethodGet, "/api/assets/"+strings.Repeat("a", 32), f.reader, nil), http.StatusMisdirectedRequest, "")
	if f.getFile.nCalled != 0 {
		t.Fatal("a replica that does not own the file called the host")
	}
}

func TestPostAsset(t *testing.T) {
	f := newDocsFixture(t, nil, defaultCodec())
	data := pngData(100)
	id := docsfile.AssetID(data)

	// The declared type is ignored.
	r := httptest.NewRequest(http.MethodPost, "/api/assets", bytes.NewReader(data))
	r.Header.Set("Authorization", "Bearer "+f.writer)
	r.Header.Set("Content-Type", "text/html")
	rec := httptest.NewRecorder()
	f.mux.ServeHTTP(rec, r)
	wantCode(t, rec, http.StatusCreated, "")
	var info struct {
		ID, Ext, Type string
		Size          int
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	if info.ID != id || info.Ext != "png" || info.Type != "image/png" || info.Size != len(data) {
		t.Fatalf("answer = %+v, want the id, png, image/png, %d", info, len(data))
	}
	if rec.Header().Get("Content-Type") != "application/json" {
		t.Errorf("Content-Type = %q", rec.Header().Get("Content-Type"))
	}

	rec = f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(data))
	wantCode(t, rec, http.StatusOK, "")
	var again struct{ ID string }
	_ = json.Unmarshal(rec.Body.Bytes(), &again)
	if again.ID != id {
		t.Fatalf("repeat answer id = %q, want %q", again.ID, id)
	}
	if f.getFile.nCalled != 1 {
		t.Errorf("the host was called %d times, want 1 (the first upload loads the store)", f.getFile.nCalled)
	}
	if len(f.loads) != 0 {
		t.Errorf("an upload called the host load hook: %v", f.loads)
	}
}

func TestPostAssetRefusals(t *testing.T) {
	small := docsfile.NewCodec(4<<20, 1<<20, 1<<10, 0)
	f := newDocsFixture(t, nil, small)

	wantCode(t, f.do(http.MethodPost, "/api/assets", f.reader, bytes.NewReader(pngData(5))), http.StatusForbidden, "read-only")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, strings.NewReader("<html><svg/></html>")), http.StatusUnsupportedMediaType, "image-type")
	for name, body := range map[string]string{
		"svg":                 `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`,
		"svg with a prolog":   `<?xml version="1.0"?><!DOCTYPE svg><svg/>`,
		"png of zero by zero": string(pngSized(0, 0)),
		"png cut after IHDR":  string(pngData(0)[:30]),
	} {
		t.Run(name, func(t *testing.T) {
			wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, strings.NewReader(body)), http.StatusUnsupportedMediaType, "image-type")
		})
	}
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngSized(20000, 20000))), http.StatusRequestEntityTooLarge, "image-dimensions")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngSized(1<<31, 1))), http.StatusRequestEntityTooLarge, "image-dimensions")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngSized(docsfile.MaxImageSide+1, 1))), http.StatusRequestEntityTooLarge, "image-dimensions")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngSized(docsfile.MaxImageSide, 3052))), http.StatusRequestEntityTooLarge, "image-dimensions")
	if f.getFile.nCalled != 0 {
		t.Errorf("a refused image loaded the host file %d times, want 0", f.getFile.nCalled)
	}
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngSized(docsfile.MaxImageSide, 3051))), http.StatusCreated, "")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(nil)), http.StatusUnsupportedMediaType, "image-type")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngData(1<<10))), http.StatusRequestEntityTooLarge, "image-too-large")

	// A body with no declared length hits the read limit.
	r := httptest.NewRequest(http.MethodPost, "/api/assets", io.NopCloser(bytes.NewReader(pngData(1<<11))))
	r.ContentLength = -1
	r.Header.Set("Authorization", "Bearer "+f.writer)
	rec := httptest.NewRecorder()
	f.mux.ServeHTTP(rec, r)
	wantCode(t, rec, http.StatusRequestEntityTooLarge, "image-too-large")

	// Exactly on the limit passes.
	edge := pngData(1<<10 - 33)
	if len(edge) != 1<<10 {
		t.Fatalf("test data has %d bytes", len(edge))
	}
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(edge)), http.StatusCreated, "")
}

func TestPostAssetRefusesAFullStore(t *testing.T) {
	// The budget is 4 KiB minus the reserve of the document, which is a quarter of the limit.
	codec := docsfile.NewCodec(4<<10, 1<<10, 4<<10, 0)
	f := newDocsFixture(t, nil, codec)
	if codec.AssetBudget() != 3<<10 {
		t.Fatalf("AssetBudget() = %d, want 3 KiB", codec.AssetBudget())
	}
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngData(2000))), http.StatusCreated, "")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngData(1500))), http.StatusRequestEntityTooLarge, "file-too-large")
	// The same bytes again are not new bytes.
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngData(2000))), http.StatusOK, "")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngData(500))), http.StatusCreated, "")
}

func TestPostAssetCountsTheAssetsOfTheHostFile(t *testing.T) {
	codec := docsfile.NewCodec(4<<10, 1<<10, 4<<10, 0)
	host := archiveOf(t, `{"format":1}`, pngData(2000))
	f := newDocsFixture(t, host, codec)
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngData(1500))), http.StatusRequestEntityTooLarge, "file-too-large")
}

func TestGetAssetAnswersEachUser(t *testing.T) {
	asset := pngData(50)
	id := docsfile.AssetID(asset)
	f := newDocsFixture(t, archiveOf(t, `{"format":1}`, asset), defaultCodec())

	// The store is not loaded: the first request loads the archive with the token of the caller.
	rec := f.do(http.MethodGet, "/api/assets/"+id, f.reader, nil)
	wantCode(t, rec, http.StatusOK, "")
	if !bytes.Equal(rec.Body.Bytes(), asset) {
		t.Fatal("body differs from the asset")
	}
	if f.getFile.nCalled != 1 || f.getFile.gotTok != "wopi-bob" {
		t.Fatalf("host calls = %d, token %q, want one call with the token of the reader", f.getFile.nCalled, f.getFile.gotTok)
	}
	if len(f.loads) != 0 {
		t.Errorf("a lazy load called the host load hook: %v", f.loads)
	}
	for k, want := range map[string]string{
		"Content-Type":            "image/png",
		"X-Content-Type-Options":  "nosniff",
		"Content-Security-Policy": "default-src 'none'; sandbox",
		"Cache-Control":           "private, max-age=31536000, immutable",
		"Content-Disposition":     "attachment",
		"Content-Length":          strconv.Itoa(len(asset)),
	} {
		if got := rec.Header().Get(k); got != want {
			t.Errorf("%s = %q, want %q", k, got, want)
		}
	}

	rec = f.do(http.MethodGet, "/api/assets/"+id, f.writer, nil)
	wantCode(t, rec, http.StatusOK, "")
	if f.getFile.nCalled != 1 {
		t.Errorf("the second request called the host again (%d calls)", f.getFile.nCalled)
	}
}

func TestHeadAsset(t *testing.T) {
	asset := pngData(50)
	id := docsfile.AssetID(asset)
	f := newDocsFixture(t, archiveOf(t, `{"format":1}`, asset), defaultCodec())
	rec := f.do(http.MethodHead, "/api/assets/"+id, f.reader, nil)
	wantCode(t, rec, http.StatusOK, "")
	if rec.Header().Get("Content-Length") != strconv.Itoa(len(asset)) || rec.Header().Get("Content-Type") != "image/png" {
		t.Errorf("HEAD headers = %v", rec.Header())
	}
	wantCode(t, f.do(http.MethodHead, "/api/assets/"+strings.Repeat("b", 32), f.reader, nil), http.StatusNotFound, "")
}

func TestGetAssetStatusCodes(t *testing.T) {
	f := newDocsFixture(t, archiveOf(t, `{"format":1}`), defaultCodec())
	wantCode(t, f.do(http.MethodGet, "/api/assets/"+strings.Repeat("c", 32), f.reader, nil), http.StatusNotFound, "not-found")
	for _, bad := range []string{"short", strings.Repeat("c", 31), strings.Repeat("c", 33), strings.Repeat("C", 32), strings.Repeat("z", 32), "..%2f..%2fetc%2fpasswd"} {
		wantCode(t, f.do(http.MethodGet, "/api/assets/"+bad, f.reader, nil), http.StatusBadRequest, "bad-id")
	}
}

func TestGetAssetWithAnInvalidHostFile(t *testing.T) {
	f := newDocsFixture(t, []byte("junk"), defaultCodec())
	wantCode(t, f.do(http.MethodGet, "/api/assets/"+strings.Repeat("c", 32), f.reader, nil), http.StatusUnprocessableEntity, "docs-invalid")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngData(5))), http.StatusUnprocessableEntity, "docs-invalid")
}

func TestConcurrentLazyLoadsCallTheHostOnce(t *testing.T) {
	asset := pngData(50)
	id := docsfile.AssetID(asset)
	f := newDocsFixture(t, archiveOf(t, `{"format":1}`, asset), defaultCodec())
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			rec := f.do(http.MethodGet, "/api/assets/"+id, f.reader, nil)
			if rec.Code != http.StatusOK {
				t.Errorf("status = %d", rec.Code)
			}
		})
	}
	wg.Wait()
	if f.getFile.nCalled != 1 {
		t.Fatalf("the host was called %d times, want 1", f.getFile.nCalled)
	}
}

// A slow upload must pass the read timeout of the server: the handler extends the deadline.
func TestPostAssetExtendsTheReadDeadline(t *testing.T) {
	f := newDocsFixture(t, nil, defaultCodec())
	dir, err := os.MkdirTemp("", "fa")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: f.mux, ReadTimeout: 150 * time.Millisecond}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", sock)
	}}}

	data := pngData(200)
	pr, pw := io.Pipe()
	go func() {
		_, _ = pw.Write(data[:100])
		time.Sleep(400 * time.Millisecond)
		_, _ = pw.Write(data[100:])
		_ = pw.Close()
	}()
	req, _ := http.NewRequest(http.MethodPost, "http://unix/api/assets", pr)
	req.Header.Set("Authorization", "Bearer "+f.writer)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("slow upload: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("slow upload: status %d, body %s", resp.StatusCode, body)
	}
}

func TestDocsPostAssetTellsTheNotifierOnlyForANewAsset(t *testing.T) {
	f := newDocsFixture(t, nil, defaultCodec())
	data := pngData(7)
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(data)), http.StatusCreated, "")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(data)), http.StatusOK, "")
	f.stores.mu.Lock()
	defer f.stores.mu.Unlock()
	if f.stores.added != 1 {
		t.Fatalf("the notifier got %d calls, want 1", f.stores.added)
	}
}
