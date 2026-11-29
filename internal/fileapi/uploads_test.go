package fileapi_test

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

// firstRead closes started at the first read of the body: the handler has then taken its slot.
type firstRead struct {
	io.Reader
	once    sync.Once
	started chan struct{}
}

func (r *firstRead) Read(p []byte) (int, error) {
	r.once.Do(func() { close(r.started) })
	return r.Reader.Read(p)
}

// slowUpload starts an upload whose body stays open until the returned function is called.
func (f *docsFixture) slowUpload(bearer string) (finish func()) {
	pr, pw := io.Pipe()
	body := &firstRead{Reader: pr, started: make(chan struct{})}
	req := httptest.NewRequest(http.MethodPost, "/api/assets", body)
	req.Header.Set("Authorization", "Bearer "+bearer)
	done := make(chan struct{})
	go func() {
		f.mux.ServeHTTP(httptest.NewRecorder(), req)
		close(done)
	}()
	select {
	case <-body.started:
	case <-done:
		f.t.Fatal("the slow upload ended before it read its body")
	}
	return func() {
		_ = pw.CloseWithError(io.ErrUnexpectedEOF)
		<-done
	}
}

func (f *docsFixture) tokenOfRoom(n int) string {
	id := "room-" + strconv.Itoa(n)
	return mintToken(f.t, f.sessions, session.MintParams{
		FileID: id, WOPISrc: "https://drive.example/files/" + id, UserID: "alice", AccessToken: "wopi-alice", CanWrite: true, Editor: editors.Docs,
	})
}

// probe sends complete uploads of new images until the answer is 429 (refused) or is not 429, or the wait ends.
func (f *docsFixture) probe(bearer string, refused bool) bool {
	deadline := time.Now().Add(2 * time.Second)
	for n := 20; ; n++ {
		rec := f.do(http.MethodPost, "/api/assets", bearer, bytes.NewReader(pngData(n)))
		if (rec.Code == http.StatusTooManyRequests) == refused || time.Now().After(deadline) {
			if rec.Code == http.StatusTooManyRequests {
				wantCode(f.t, rec, http.StatusTooManyRequests, "too-many-uploads")
			}
			return (rec.Code == http.StatusTooManyRequests) == refused
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestPostAssetRefusesAnUploadAboveTheCapOfARoom(t *testing.T) {
	f := newDocsFixture(t, nil, defaultCodec())
	var finish []func()
	for range 4 {
		finish = append(finish, f.slowUpload(f.writer))
		t.Cleanup(finish[len(finish)-1])
	}
	if !f.probe(f.writer, true) {
		t.Fatal("the fifth upload of one room was not refused with 429")
	}
	if !f.probe(f.tokenOfRoom(1), false) {
		t.Error("an upload of another room was refused")
	}
	finish[0]()
	if !f.probe(f.writer, false) {
		t.Error("an upload was refused after a slot became free")
	}
}

func TestPostAssetRefusesAnUploadAboveTheCapOfTheProcess(t *testing.T) {
	f := newDocsFixture(t, nil, defaultCodec(), fileapi.WithUploadCaps(4, 3))
	for n := range 3 {
		finish := f.slowUpload(f.tokenOfRoom(n))
		t.Cleanup(finish)
	}
	if !f.probe(f.tokenOfRoom(9), true) {
		t.Fatal("the upload above the cap of the process was not refused with 429")
	}
}
