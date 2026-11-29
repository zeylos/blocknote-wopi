package fileapi_test

import (
	"bytes"
	"net/http"
	"strings"
	"testing"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
)

func TestKeptAssetIsNeverServedAndNeverUploadedAgain(t *testing.T) {
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`)
	big := pngSized(docsfile.MaxImageSide+1, 1)
	host, err := docsfile.Write([]byte(`{"format":1}`), []docsfile.Asset{
		{ID: docsfile.AssetID(svg), Ext: "svg", Data: svg, Kept: true},
		{ID: docsfile.AssetID(big), Ext: "png", Data: big, Kept: true},
	}, docsfile.UniformLimits(1<<22))
	if err != nil {
		t.Fatal(err)
	}
	f := newDocsFixture(t, host, defaultCodec())
	for _, id := range []string{docsfile.AssetID(svg), docsfile.AssetID(big), strings.Repeat("a", 32)} {
		wantCode(t, f.do(http.MethodGet, "/api/assets/"+id, f.reader, nil), http.StatusNotFound, "not-found")
		wantCode(t, f.do(http.MethodHead, "/api/assets/"+id, f.reader, nil), http.StatusNotFound, "")
	}
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(svg)), http.StatusUnsupportedMediaType, "image-type")
	wantCode(t, f.do(http.MethodPost, "/api/assets", f.writer, bytes.NewReader(big)), http.StatusRequestEntityTooLarge, "image-dimensions")

	body := `{"format":1,"blocks":[{"url":"asset:` + docsfile.AssetID(svg) + `"}]}`
	wantCode(t, f.do(http.MethodPut, pushQuery, f.writer, strings.NewReader(body)), http.StatusNoContent, "")
}

func TestFileUploadReplacesAKeptAsset(t *testing.T) {
	big := pngSized(docsfile.MaxImageSide+1, 1)
	id := docsfile.AssetID(big)
	host, err := docsfile.Write([]byte(`{"format":1}`), []docsfile.Asset{{ID: id, Ext: "png", Data: big, Kept: true}}, docsfile.UniformLimits(1<<22))
	if err != nil {
		t.Fatal(err)
	}
	f := newDocsFixture(t, host, defaultCodec())
	wantCode(t, f.do(http.MethodGet, "/api/assets/"+id, f.reader, nil), http.StatusNotFound, "not-found")
	rec := f.post(f.writer, "?kind=file", big)
	wantCode(t, rec, http.StatusCreated, "")
	if a := answerOf(t, rec); a.ID != id || a.Ext != "bin" || a.Type != "application/octet-stream" || a.Used != int64(len(big)) {
		t.Errorf("answer = %+v, want the bin asset and the same used bytes", a)
	}
	got := f.do(http.MethodGet, "/api/assets/"+id, f.reader, nil)
	wantCode(t, got, http.StatusOK, "")
	if got.Header().Get("Content-Type") != "application/octet-stream" || !bytes.Equal(got.Body.Bytes(), big) {
		t.Errorf("served type %q, %d bytes, want the stored bin asset", got.Header().Get("Content-Type"), got.Body.Len())
	}
	wantCode(t, f.post(f.writer, "?kind=file", big), http.StatusOK, "")
}
