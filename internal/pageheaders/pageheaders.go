// Package pageheaders sets the security headers of each answer that serves the
// editor page or its assets.
package pageheaders

import (
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// Origin returns the canonical scheme://host[:port] of u: the scheme and the host in lower case, and no
// default port. The origin allowlist, the CSP, and the WOPISrc of a session all use this one form.
func Origin(u *url.URL) string {
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port := canonicalPort(u.Port()); port != "" && port != map[string]string{"http": "80", "https": "443"}[scheme] {
		host += ":" + port
	}
	return scheme + "://" + host
}

// canonicalPort writes a numeric port with no leading zero.
func canonicalPort(port string) string {
	if n, err := strconv.Atoi(port); err == nil {
		return strconv.Itoa(n)
	}
	return port
}

// Headers holds the header values for one set of allowed frame ancestors.
type Headers struct {
	csp string
}

// New builds the headers. An empty list of frame origins denies framing.
func New(frameOrigins []string) Headers {
	ancestors := "'none'"
	if len(frameOrigins) > 0 {
		ancestors = strings.Join(frameOrigins, " ")
	}
	// style-src needs 'unsafe-inline' for the inline styles of Mantine and BlockNote.
	// connect-src 'self' also covers the WebSocket of the same origin.
	// media-src blob: lets the page play a video or an audio file from the blob that it makes of an asset.
	// worker-src 'self' lets the page start its own parse worker. No other worker source is allowed.
	return Headers{csp: "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
		"img-src 'self' data: blob:; media-src blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self'; base-uri 'none'; " +
		"form-action 'none'; object-src 'none'; frame-ancestors " + ancestors}
}

// Set writes the headers.
func (h Headers) Set(header http.Header) {
	header.Set("Content-Security-Policy", h.csp)
	header.Set("Referrer-Policy", "no-referrer")
	header.Set("X-Content-Type-Options", "nosniff")
}

// Wrap sets the headers on each answer of next.
func (h Headers) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.Set(w.Header())
		next.ServeHTTP(w, r)
	})
}
