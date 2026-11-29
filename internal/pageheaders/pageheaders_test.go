package pageheaders

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func TestPolicyAllowsOnlyOwnWorkers(t *testing.T) {
	header := http.Header{}
	New(nil).Set(header)
	csp := header.Get("Content-Security-Policy")
	if strings.Count(csp, "worker-src") != 1 || !strings.Contains(csp, "worker-src 'self';") {
		t.Errorf("Content-Security-Policy = %q, want worker-src 'self' once", csp)
	}
	if !strings.HasSuffix(csp, "frame-ancestors 'none'") {
		t.Errorf("Content-Security-Policy = %q, want frame-ancestors at its end", csp)
	}
}

func TestPolicyUsesFrameOrigins(t *testing.T) {
	header := http.Header{}
	New([]string{"http://wopi.test"}).Set(header)
	if csp := header.Get("Content-Security-Policy"); !strings.HasSuffix(csp, "frame-ancestors http://wopi.test") {
		t.Errorf("Content-Security-Policy = %q", csp)
	}
}

func TestOriginWritesThePortWithNoLeadingZero(t *testing.T) {
	for raw, want := range map[string]string{
		"https://h:0443":    "https://h",
		"http://h:0080":     "http://h",
		"https://h:08443":   "https://h:8443",
		"HTTPS://H:443":     "https://h",
		"http://[::1]:0300": "http://[::1]:300",
	} {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		if got := Origin(u); got != want {
			t.Errorf("Origin(%q) = %q, want %q", raw, got, want)
		}
	}
}
