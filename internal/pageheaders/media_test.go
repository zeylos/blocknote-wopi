package pageheaders

import (
	"net/http"
	"strings"
	"testing"
)

func TestPolicyAllowsMediaFromBlobsOnly(t *testing.T) {
	header := http.Header{}
	New(nil).Set(header)
	csp := header.Get("Content-Security-Policy")
	if strings.Count(csp, "media-src") != 1 || !strings.Contains(csp, "media-src blob:;") {
		t.Errorf("Content-Security-Policy = %q, want media-src blob: once", csp)
	}
	for _, want := range []string{"default-src 'none'", "object-src 'none'", "connect-src 'self'"} {
		if !strings.Contains(csp, want) {
			t.Errorf("Content-Security-Policy = %q, want %q", csp, want)
		}
	}
	if strings.Contains(csp, "frame-src") {
		t.Errorf("Content-Security-Policy = %q, must have no frame-src", csp)
	}
}
