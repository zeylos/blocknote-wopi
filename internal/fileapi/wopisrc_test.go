package fileapi_test

import (
	"net/http"
	"testing"

	"github.com/zeylos/blocknote-wopi/internal/fileapi"
	"github.com/zeylos/blocknote-wopi/internal/session"
)

type srcObserver struct{ observed int }

func (o *srcObserver) Observe(session.Claims)          { o.observed++ }
func (*srcObserver) AllowsWOPISrc(session.Claims) bool { return false }

func TestWOPISrcOfAnotherRoomIsRefusedBeforeObserve(t *testing.T) {
	obs := &srcObserver{}
	f := newDocsFixture(t, archiveOf(t, `{"format":1}`), defaultCodec(), fileapi.WithObserver(obs))
	wantCode(t, f.do(http.MethodGet, "/api/file", f.writer, nil), http.StatusUnauthorized, "")
	if obs.observed != 0 {
		t.Fatalf("Observe ran %d times for a refused session, want 0", obs.observed)
	}
}

type reasonAdmitter struct {
	reason   fileapi.Admission
	observed int
}

func (o *reasonAdmitter) Observe(session.Claims) { o.observed++ }

func (o *reasonAdmitter) Admit(session.Claims) fileapi.Admission { return o.reason }

func TestAdmissionReasonSetsTheAnswer(t *testing.T) {
	tests := []struct {
		name   string
		reason fileapi.Admission
		status int
		code   string
	}{
		{"WOPISrc", fileapi.RefusedWOPISrc, http.StatusUnauthorized, ""},
		{"editor", fileapi.RefusedEditor, http.StatusConflict, "editor-mismatch"},
		{"admitted", fileapi.Admitted, http.StatusOK, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			obs := &reasonAdmitter{reason: tt.reason}
			f := newDocsFixture(t, archiveOf(t, `{"format":1}`), defaultCodec(), fileapi.WithObserver(obs))
			wantCode(t, f.do(http.MethodGet, "/api/file", f.writer, nil), tt.status, tt.code)
		})
	}
}
