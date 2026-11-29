package fileapi_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

func TestPutFileKeepsThePositionTheInstanceAndTheFullMarkWithTheDocument(t *testing.T) {
	const epoch = "0123456789abcdef0123456789abcdef"
	tests := []struct {
		name     string
		query    string
		wantFull bool
		later    bool
	}{
		{"full push", "&full=1", true, false},
		{"push without full", "", false, false},
		{"exit push with full", "&exit=1&full=1", true, true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			sessions := testSessions(t)
			const wopiSrc = "https://drive.example/files/file-g"
			writer := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: wopiSrc, CanWrite: true})
			store := newMemStore()
			h := fileapi.New(sessions, &stubGetFile{}, store, 1024,
				fileapi.WithEpochGuard(func(_ string, req fileapi.PushRequest, fn fileapi.StoreFunc) fileapi.GuardResult {
					if tt.later {
						req.Later(6, "inst-later")
						return fileapi.GuardUnedited
					}
					fn(4, "inst-1")
					return fileapi.GuardRan
				}))
			mux := http.NewServeMux()
			h.RegisterRoutes(mux, identityWrap)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file?pos=9&n=1&epoch="+epoch+tt.query, "# Doc\n", writer))
			if rec.Code != http.StatusNoContent && rec.Code != http.StatusAccepted {
				t.Fatalf("status = %d", rec.Code)
			}
			meta := store.meta(wopiSrc)
			wantPos, wantInstance := uint64(4), "inst-1"
			if tt.later {
				wantPos, wantInstance = 6, "inst-later"
			}
			if meta.Pos != wantPos || meta.Instance != wantInstance || meta.Full != tt.wantFull || meta.Epoch != epoch {
				t.Fatalf("meta = %+v, want pos %d, instance %q, full %v", meta, wantPos, wantInstance, tt.wantFull)
			}
		})
	}
}

func TestPutFileRefusesAFullValueThatIsNotOne(t *testing.T) {
	sessions := testSessions(t)
	const wopiSrc = "https://drive.example/files/file-g"
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: wopiSrc, CanWrite: true})
	h := fileapi.New(sessions, &stubGetFile{}, newMemStore(), 1024,
		fileapi.WithEpochGuard(func(string, fileapi.PushRequest, fileapi.StoreFunc) fileapi.GuardResult {
			t.Error("the guard ran")
			return fileapi.GuardRan
		}))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)
	for _, v := range []string{"0", "true", "2"} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file?pos=1&n=1&full="+v+"&epoch=0123456789abcdef0123456789abcdef", "x", writer))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("full=%s: status %d, want 400", v, rec.Code)
		}
	}
}

type mismatchStore struct{ *memStore }

func (mismatchStore) PutDocument(string, []byte, fileapi.DocumentMeta) error {
	return fileapi.ErrWOPISrcMismatch
}

func putWithGuard(t *testing.T, sessions *session.Manager, store fileapi.RoomStore, writer string) *httptest.ResponseRecorder {
	t.Helper()
	h := fileapi.New(sessions, &stubGetFile{}, store, 1024,
		fileapi.WithEpochGuard(func(_ string, _ fileapi.PushRequest, fn fileapi.StoreFunc) fileapi.GuardResult {
			fn(1, "inst")
			return fileapi.GuardRan
		}))
	mux := http.NewServeMux()
	h.RegisterRoutes(mux, identityWrap)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, newRequest(http.MethodPut, "/api/file?pos=0&n=1&epoch=0123456789abcdef0123456789abcdef", "# Doc\n", writer))
	return rec
}

func TestPutFileAnswers401WhenTheStoreRefusesTheWOPISrc(t *testing.T) {
	sessions := testSessions(t)
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: "https://drive.example/files/file-g", CanWrite: true})
	rec := putWithGuard(t, sessions, mismatchStore{newMemStore()}, writer)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
}

func TestPutFilePassesTheFileIDToTheStore(t *testing.T) {
	sessions := testSessions(t)
	const wopiSrc = "https://drive.example/files/file-g"
	writer := mintToken(t, sessions, session.MintParams{FileID: "file-g", WOPISrc: wopiSrc, CanWrite: true})
	store := newMemStore()
	if rec := putWithGuard(t, sessions, store, writer); rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rec.Code)
	}
	if got := store.meta(wopiSrc).FileID; got != "file-g" {
		t.Fatalf("DocumentMeta.FileID = %q, want file-g", got)
	}
}
