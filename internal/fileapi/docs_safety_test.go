package fileapi_test

import (
	"bytes"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

const pushQuery = "/api/file?pos=0&n=1&epoch=0123456789abcdef0123456789abcdef"

// A push that is not a valid document.json gets 422 before the guard and the store.
func TestDocsPutRefusesABadDocument(t *testing.T) {
	var guardCalls int
	guard := func(_ string, _ fileapi.PushRequest, fn fileapi.StoreFunc) fileapi.GuardResult {
		guardCalls++
		fn(1, "inst")
		return fileapi.GuardRan
	}
	f := newDocsFixture(t, nil, defaultCodec(), fileapi.WithEpochGuard(guard))
	for body, code := range map[string]string{
		"not json":                  "docs-invalid",
		`{"schema":1}`:              "docs-invalid",
		`{"format":2,"blocks":[]}`:  "docs-newer",
		strings.Repeat("[", 20000):  "docs-invalid",
		`{"format":1,"schema":"x"}`: "docs-invalid",
		"":                          "docs-invalid",
	} {
		wantCode(t, f.do(http.MethodPut, pushQuery, f.writer, strings.NewReader(body)), http.StatusUnprocessableEntity, code)
	}
	if guardCalls != 0 {
		t.Fatalf("the guard ran %d times for a bad document", guardCalls)
	}
	if _, ok := f.store.GetDocument(docsSrc); ok {
		t.Fatal("the store holds a bad document")
	}

	good := `{"format":1,"schema":1,"blocks":[]}`
	wantCode(t, f.do(http.MethodPut, pushQuery, f.writer, strings.NewReader(good)), http.StatusNoContent, "")
	if guardCalls != 1 {
		t.Fatalf("the guard ran %d times, want 1", guardCalls)
	}
	// The other checks keep their order: a reader gets 403 first, and a bad query gets 400.
	wantCode(t, f.do(http.MethodPut, pushQuery, f.reader, strings.NewReader("junk")), http.StatusForbidden, "")
	wantCode(t, f.do(http.MethodPut, "/api/file?pos=0&n=1&epoch=bad", f.writer, strings.NewReader("junk")), http.StatusBadRequest, "")
	// An md session pushes any bytes.
	wantCode(t, f.do(http.MethodPut, pushQuery, f.md, strings.NewReader("# text")), http.StatusNoContent, "")
}

func TestDocsPutGuardOrderForAGoodDocument(t *testing.T) {
	for name, res := range map[string]struct {
		result fileapi.GuardResult
		status int
	}{
		"stale":    {fileapi.GuardStale, http.StatusConflict},
		"unedited": {fileapi.GuardUnedited, http.StatusAccepted},
		"older":    {fileapi.GuardOlder, http.StatusOK},
	} {
		t.Run(name, func(t *testing.T) {
			guard := func(string, fileapi.PushRequest, fileapi.StoreFunc) fileapi.GuardResult { return res.result }
			f := newDocsFixture(t, nil, defaultCodec(), fileapi.WithEpochGuard(guard))
			wantCode(t, f.do(http.MethodPut, pushQuery, f.writer, strings.NewReader(`{"format":1}`)), res.status, "")
		})
	}
}

// editorObserver is an Admitter that fixes the editor of a file at its first session.
type editorObserver struct {
	mu      sync.Mutex
	editors map[string]string
	seen    int
}

func (o *editorObserver) Observe(c session.Claims) { o.Admit(c) }

func (o *editorObserver) Admit(c session.Claims) fileapi.Admission {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.editors == nil {
		o.editors = map[string]string{}
	}
	if ed, ok := o.editors[c.WOPISrc]; ok && ed != c.Editor {
		return fileapi.RefusedEditor
	}
	o.editors[c.WOPISrc] = c.Editor
	o.seen++
	return fileapi.Admitted
}

// A session with another editor than the room gets 409 on each file route.
func TestEditorMismatchIsRefusedOnEachRoute(t *testing.T) {
	obs := &editorObserver{}
	f := newDocsFixture(t, archiveOf(t, `{"format":1}`), defaultCodec(), fileapi.WithObserver(obs))
	_ = f.store.PutDocument(docsSrc, []byte(`{"format":1,"retained":true}`), fileapi.DocumentMeta{})
	id := strings.Repeat("a", 32)

	wantCode(t, f.do(http.MethodGet, "/api/file", f.writer, nil), http.StatusOK, "")
	seen := obs.seen
	for _, tc := range []struct{ method, target string }{
		{http.MethodGet, "/api/file"},
		{http.MethodPut, pushQuery},
		{http.MethodGet, "/api/file/conflict"},
		{http.MethodPost, "/api/file/conflict/resolve"},
		{http.MethodPost, "/api/assets"},
		{http.MethodGet, "/api/assets/" + id},
		{http.MethodHead, "/api/assets/" + id},
	} {
		rec := f.do(tc.method, tc.target, f.md, strings.NewReader(`{}`))
		if tc.method == http.MethodHead {
			if rec.Code != http.StatusConflict {
				t.Errorf("%s %s: status %d, want 409", tc.method, tc.target, rec.Code)
			}
			continue
		}
		wantCode(t, rec, http.StatusConflict, "editor-mismatch")
	}
	if obs.seen != seen {
		t.Fatal("a refused session was observed")
	}
	if body := f.do(http.MethodGet, "/api/file", f.md, nil).Body.String(); strings.Contains(body, "retained") {
		t.Fatal("the retained document went to a session with another editor")
	}
}

func TestEditorMismatchMdFirst(t *testing.T) {
	obs := &editorObserver{}
	f := newDocsFixture(t, []byte("# text\n"), defaultCodec(), fileapi.WithObserver(obs))
	if rec := f.do(http.MethodGet, "/api/file", f.md, nil); rec.Code != http.StatusOK || rec.Body.String() != "# text\n" {
		t.Fatalf("md session: status %d", rec.Code)
	}
	wantCode(t, f.do(http.MethodGet, "/api/file", f.writer, nil), http.StatusConflict, "editor-mismatch")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, strings.NewReader("x")), http.StatusConflict, "editor-mismatch")
	if f.stores.AssetStore(session.Claims{WOPISrc: docsSrc, Editor: editors.Docs}).Loaded() {
		t.Fatal("a refused docs session loaded a store")
	}
}

type countingCodec struct {
	*docsfile.Codec
	mu      sync.Mutex
	unpacks int
}

func (c *countingCodec) Unpack(b []byte) ([]byte, []docsfile.Asset, error) {
	c.mu.Lock()
	c.unpacks++
	c.mu.Unlock()
	return c.Codec.Unpack(b)
}

// A loop of loads of one bad host file does not parse it again and again.
func TestBadHostFileIsParsedOnceForAVersion(t *testing.T) {
	codec := &countingCodec{Codec: defaultCodec()}
	f := newDocsFixture(t, []byte("junk"), codec)
	for range 5 {
		wantCode(t, f.do(http.MethodGet, "/api/file", f.writer, nil), http.StatusUnprocessableEntity, "docs-invalid")
	}
	if codec.unpacks != 1 {
		t.Fatalf("Unpack ran %d times for 5 requests, want 1", codec.unpacks)
	}
}

// N1(2): a push whose body plus the assets of the store pass the limit of the host file gets 413.
func TestDocsPutRefusesADocumentThatThePackCannotHold(t *testing.T) {
	var guardCalls int
	guard := func(_ string, _ fileapi.PushRequest, fn fileapi.StoreFunc) fileapi.GuardResult {
		guardCalls++
		fn(1, "inst")
		return fileapi.GuardRan
	}
	codec := docsfile.NewCodec(8<<10, 1<<20, 6<<10, 0)
	f := newDocsFixture(t, nil, codec, fileapi.WithEpochGuard(guard))
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(pngData(5000))), http.StatusCreated, "")

	pad := func(n int) string { return `{"format":1,"pad":"` + strings.Repeat("x", n) + `"}` }
	body := pad(3200 - 20) // 3200 bytes, and 5033 bytes of assets
	wantCode(t, f.do(http.MethodPut, pushQuery, f.writer, strings.NewReader(body)), http.StatusRequestEntityTooLarge, "file-too-large")
	if guardCalls != 0 {
		t.Fatalf("the guard ran %d times for a push that is too large", guardCalls)
	}
	if _, ok := f.store.GetDocument(docsSrc); ok {
		t.Fatal("the store holds the document that is too large")
	}

	// The 422 check comes first: a bad body is invalid, not too large.
	wantCode(t, f.do(http.MethodPut, pushQuery, f.writer, strings.NewReader(strings.Repeat("x", 4000))), http.StatusUnprocessableEntity, "docs-invalid")

	// A body that fits passes, also at the exact limit.
	room := 8<<10 - 5033
	exact := pad(room - 21)
	if len(exact) != room {
		t.Fatalf("test body has %d bytes, want %d", len(exact), room)
	}
	wantCode(t, f.do(http.MethodPut, pushQuery, f.writer, strings.NewReader(exact)), http.StatusNoContent, "")
	wantCode(t, f.do(http.MethodPut, pushQuery, f.writer, strings.NewReader(pad(room-21+1))), http.StatusRequestEntityTooLarge, "file-too-large")
	// An md session is not subject to the rule.
	wantCode(t, f.do(http.MethodPut, pushQuery, f.md, strings.NewReader(strings.Repeat("x", 6000))), http.StatusNoContent, "")
}
