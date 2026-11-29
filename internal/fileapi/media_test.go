package fileapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
)

// mediaCodec has an image limit of 1 KiB, a media limit of 4 MiB, and an asset budget of 6 MiB.
func mediaCodec() *docsfile.Codec {
	return docsfile.NewCodec(8<<20, 1<<20, 1<<10, 0).WithMediaLimit(4 << 20)
}

func mp4Data(n int) []byte {
	return append([]byte("\x00\x00\x00\x18ftypisom\x00\x00\x00\x00"), bytes.Repeat([]byte{9}, n)...)
}

type uploadAnswer struct {
	ID     string `json:"id"`
	Ext    string `json:"ext"`
	Type   string `json:"type"`
	Size   int    `json:"size"`
	Used   int64  `json:"used"`
	Budget int64  `json:"budget"`
}

func answerOf(t *testing.T, rec *httptest.ResponseRecorder) uploadAnswer {
	t.Helper()
	var a uploadAnswer
	if err := json.Unmarshal(rec.Body.Bytes(), &a); err != nil {
		t.Fatalf("answer %q: %v", rec.Body.String(), err)
	}
	return a
}

func (f *docsFixture) post(bearer, query string, data []byte) *httptest.ResponseRecorder {
	return f.do(http.MethodPost, "/api/assets"+query, bearer, bytes.NewReader(data))
}

func TestPostAssetKinds(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	video := mp4Data(2000)
	rec := f.post(f.writer, "?kind=media", video)
	wantCode(t, rec, http.StatusCreated, "")
	got := answerOf(t, rec)
	if got.Ext != "mp4" || got.Type != "video/mp4" || got.Size != len(video) || got.Used != int64(len(video)) || got.Budget != mediaCodec().AssetBudget() {
		t.Fatalf("answer = %+v", got)
	}
	wantCode(t, f.post(f.writer, "?kind=file", video), http.StatusOK, "")

	page := []byte("<html><script>alert(1)</script></html>")
	rec = f.post(f.writer, "?kind=file", page)
	wantCode(t, rec, http.StatusCreated, "")
	if a := answerOf(t, rec); a.Ext != "bin" || a.Type != "application/octet-stream" || a.Used != int64(len(video)+len(page)) {
		t.Fatalf("answer for a file = %+v", a)
	}
	rec = f.do(http.MethodGet, "/api/assets/"+docsfile.AssetID(page), f.reader, nil)
	wantCode(t, rec, http.StatusOK, "")
	if rec.Header().Get("Content-Type") != "application/octet-stream" || rec.Header().Get("Content-Disposition") != "attachment" {
		t.Errorf("headers of a file asset: %v", rec.Header())
	}

	png := pngData(50)
	rec = f.post(f.writer, "?kind=file", png)
	if a := answerOf(t, rec); a.Ext != "png" {
		t.Errorf("an image sent as a file has the ext %q, want png", a.Ext)
	}
	wantCode(t, f.post(f.writer, "", png), http.StatusOK, "")
	wantCode(t, f.post(f.writer, "?kind=image", png), http.StatusOK, "")
}

func TestPostAssetRefusesTheWrongKind(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	wantCode(t, f.post(f.writer, "?kind=image", mp4Data(10)), http.StatusUnsupportedMediaType, "image-type")
	wantCode(t, f.post(f.writer, "", mp4Data(10)), http.StatusUnsupportedMediaType, "image-type")
	wantCode(t, f.post(f.writer, "?kind=media", pngData(10)), http.StatusUnsupportedMediaType, "media-type")
	wantCode(t, f.post(f.writer, "?kind=media", []byte("text")), http.StatusUnsupportedMediaType, "media-type")
	wantCode(t, f.post(f.writer, "?kind=media", nil), http.StatusUnsupportedMediaType, "media-type")
	for _, q := range []string{"?kind=video", "?kind=Image", "?kind=%20"} {
		wantCode(t, f.post(f.writer, q, pngData(10)), http.StatusBadRequest, "bad-kind")
	}
	wantCode(t, f.post(f.writer, "?kind=file", nil), http.StatusCreated, "")
	wantCode(t, f.post(f.writer, "?kind=file", pngSized(docsfile.MaxImageSide+1, 1)), http.StatusCreated, "")
	wantCode(t, f.post(f.writer, "?kind=image", pngSized(docsfile.MaxImageSide+1, 1)), http.StatusRequestEntityTooLarge, "image-dimensions")
}

func TestPostAssetLimitsOfTheKinds(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	wantCode(t, f.post(f.writer, "?kind=image", pngData(2000)), http.StatusRequestEntityTooLarge, "image-too-large")
	wantCode(t, f.post(f.writer, "?kind=media", mp4Data(4<<20)), http.StatusRequestEntityTooLarge, "media-too-large")
	wantCode(t, f.post(f.writer, "?kind=file", bytes.Repeat([]byte{1}, 4<<20+1)), http.StatusRequestEntityTooLarge, "media-too-large")
	big := pngData(3000)
	wantCode(t, f.post(f.writer, "?kind=file", big), http.StatusCreated, "")
	if a := answerOf(t, f.post(f.writer, "?kind=file", big)); a.Ext != "bin" {
		t.Errorf("an image above the image limit has the ext %q, want bin", a.Ext)
	}
	wantCode(t, f.post(f.writer, "?kind=media", mp4Data(3<<20)), http.StatusCreated, "")
	wantCode(t, f.post(f.writer, "?kind=media", mp4Data(3<<20+1)), http.StatusRequestEntityTooLarge, "file-too-large")
}

func TestPostAssetNeedsALengthAboveTheImageLimit(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	send := func(query string, n int) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/api/assets"+query, io.NopCloser(bytes.NewReader(mp4Data(n))))
		r.ContentLength = -1
		r.Header.Set("Authorization", "Bearer "+f.writer)
		rec := httptest.NewRecorder()
		f.mux.ServeHTTP(rec, r)
		return rec
	}
	wantCode(t, send("?kind=media", 2000), http.StatusLengthRequired, "length-required")
	wantCode(t, send("?kind=media", 100), http.StatusCreated, "")
}

func TestPostAssetKeepsTheStoredClass(t *testing.T) {
	data := pngData(40)
	host, err := docsfile.Write([]byte(`{"format":1}`), []docsfile.Asset{
		{ID: docsfile.AssetID(data), Ext: "bin", Type: "application/octet-stream", Data: data},
	}, docsfile.UniformLimits(1<<20))
	if err != nil {
		t.Fatal(err)
	}
	f := newDocsFixture(t, host, mediaCodec())
	wantCode(t, f.post(f.writer, "?kind=image", data), http.StatusUnsupportedMediaType, "image-type")
	rec := f.post(f.writer, "?kind=file", data)
	wantCode(t, rec, http.StatusOK, "")
	if a := answerOf(t, rec); a.Ext != "bin" || a.Type != "application/octet-stream" {
		t.Errorf("answer = %+v, want the stored bin asset", a)
	}
	video := mp4Data(40)
	wantCode(t, f.post(f.writer, "?kind=media", video), http.StatusCreated, "")
	rec = f.post(f.writer, "?kind=media", video)
	wantCode(t, rec, http.StatusOK, "")
}

// liveServer is a real server on a socket of the file system, for the upload deadlines.
type liveServer struct {
	client *http.Client
	dial   func() (net.Conn, error)
}

func (f *docsFixture) serve() *liveServer {
	dir, err := os.MkdirTemp("", "upl")
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		f.t.Fatal(err)
	}
	srv := &http.Server{Handler: f.mux}
	go func() { _ = srv.Serve(ln) }()
	f.t.Cleanup(func() { _ = srv.Close() })
	return &liveServer{
		client: &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		}}},
		dial: func() (net.Conn, error) { return net.Dial("unix", sock) },
	}
}

type liveUpload struct {
	body *io.PipeWriter
	done chan *http.Response
}

// largeUpload starts an upload of n bytes. The caller writes the body.
func (f *docsFixture) largeUpload(srv *liveServer, bearer, query string, n int) *liveUpload {
	pr, pw := io.Pipe()
	req, err := http.NewRequest(http.MethodPost, "http://unix/api/assets"+query, pr)
	if err != nil {
		f.t.Fatal(err)
	}
	req.ContentLength = int64(n)
	req.Header.Set("Authorization", "Bearer "+bearer)
	u := &liveUpload{body: pw, done: make(chan *http.Response, 1)}
	go func() {
		resp, err := srv.client.Do(req)
		if err != nil {
			u.done <- nil
			return
		}
		u.done <- resp
	}()
	f.t.Cleanup(func() { _ = pw.Close() })
	return u
}

func (u *liveUpload) wait(t *testing.T, d time.Duration) *http.Response {
	t.Helper()
	select {
	case resp := <-u.done:
		if resp == nil {
			t.Fatal("the upload failed before an answer")
		}
		t.Cleanup(func() { _ = resp.Body.Close() })
		return resp
	case <-time.After(d):
		t.Fatal("no answer in time")
		return nil
	}
}

func TestLargeUploadStallLosesItsSlot(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec(), fileapi.WithLargeUploadPacing(150*time.Millisecond, 1024))
	srv := f.serve()
	stalled := f.largeUpload(srv, f.writer, "?kind=media", 5000)
	_, _ = stalled.body.Write(mp4Data(1000))
	resp := stalled.wait(t, 3*time.Second)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("stalled upload = %d, want 400", resp.StatusCode)
	}
	again := f.largeUpload(srv, f.writer, "?kind=media", 2000)
	go func() {
		_, _ = again.body.Write(mp4Data(2000 - 16))
		_ = again.body.Close()
	}()
	if resp := again.wait(t, 3*time.Second); resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload after the stall = %d, want 201", resp.StatusCode)
	}
}

func TestLargeUploadKeepsGoingWhileBytesArrive(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec(), fileapi.WithLargeUploadPacing(300*time.Millisecond, 1024))
	srv := f.serve()
	data := mp4Data(5000 - 12)
	up := f.largeUpload(srv, f.writer, "?kind=media", len(data))
	go func() {
		for off := 0; off < len(data); off += 1024 {
			time.Sleep(150 * time.Millisecond)
			_, _ = up.body.Write(data[off:min(off+1024, len(data))])
		}
		_ = up.body.Close()
	}()
	if resp := up.wait(t, 5*time.Second); resp.StatusCode != http.StatusCreated {
		t.Fatalf("slow upload = %d, want 201", resp.StatusCode)
	}
}

func TestCancelUploadsEndsAnUploadInProgress(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	srv := f.serve()
	up := f.largeUpload(srv, f.writer, "?kind=media", 5000)
	_, _ = up.body.Write(mp4Data(100))
	time.Sleep(100 * time.Millisecond)
	f.handler.CancelUploads()
	if resp := up.wait(t, 3*time.Second); resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("cancelled upload = %d, want 503", resp.StatusCode)
	}
	rec := f.post(f.writer, "?kind=media", mp4Data(100))
	wantCode(t, rec, http.StatusServiceUnavailable, "shutting-down")
	if !strings.Contains(rec.Header().Get("Content-Type"), "json") {
		t.Errorf("content type = %q", rec.Header().Get("Content-Type"))
	}
}

// The format of document.json is 1 when the room holds media. A higher format gives docs-newer.
func TestDocsPutRefusesDocumentFormat2WithMedia(t *testing.T) {
	f := newDocsFixture(t, nil, mediaCodec())
	wantCode(t, f.post(f.writer, "?kind=media", mp4Data(100)), http.StatusCreated, "")
	for _, body := range []string{`{"format":2,"schema":2,"blocks":[]}`, `{"format":2,"blocks":[]}`} {
		wantCode(t, f.do(http.MethodPut, pushQuery, f.writer, strings.NewReader(body)), http.StatusUnprocessableEntity, "docs-newer")
	}
	if _, ok := f.store.GetDocument(docsSrc); ok {
		t.Fatal("the store holds a document of format 2")
	}
	wantCode(t, f.do(http.MethodPut, pushQuery, f.writer, strings.NewReader(`{"format":1,"schema":2,"blocks":[]}`)), http.StatusNoContent, "")
}
