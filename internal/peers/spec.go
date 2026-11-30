package peers

import (
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

// normalizePeerURL validates raw as an absolute http URL with a host, an optional port, and no path,
// query, fragment, or user info. It returns the canonical form: a lower-case host, an IPv6 address
// in brackets, and no port 80.
func normalizePeerURL(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "http":
	case "https":
		return "", fmt.Errorf("scheme https is not supported: TLS between replicas is not supported, use http")
	default:
		return "", fmt.Errorf("scheme must be http")
	}
	if err := checkPeerParts(u); err != nil {
		return "", err
	}
	host := u.Hostname()
	if addr, err := netip.ParseAddr(host); err == nil {
		host = addr.Unmap().String()
	}
	return peerURL(host, u.Port()), nil
}

func checkPeerParts(u *url.URL) error {
	host := u.Hostname()
	switch {
	case host == "":
		return fmt.Errorf("missing host")
	case strings.Contains(host, "%"):
		return fmt.Errorf("an IPv6 zone is not supported")
	case u.User != nil:
		return fmt.Errorf("must not have user info")
	case u.Path != "" && u.Path != "/":
		return fmt.Errorf("must not have a path")
	case u.RawQuery != "" || u.Fragment != "":
		return fmt.Errorf("must not have a query or fragment")
	}
	if port := u.Port(); port != "" {
		if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
			return fmt.Errorf("port %q is not in the range 1 to 65535", port)
		}
	}
	return nil
}

// peerURL builds the canonical URL of a peer from a host and a port. Both the list sources and the
// DNS source use it, so that equal peers give equal strings.
func peerURL(host, port string) string {
	host = strings.ToLower(host)
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if n, err := strconv.Atoi(port); err != nil || n == 80 {
		port = ""
	} else {
		port = strconv.Itoa(n)
	}
	if port == "" {
		return "http://" + host
	}
	return "http://" + host + ":" + port
}

// parseDNSSpec parses the part of a "dns:" spec after the prefix into a
// host and a port. It rejects a missing host and a non-numeric or
// out-of-range port; it does not resolve the host.
func parseDNSSpec(rest string) (host, port string, err error) {
	host, port, err = net.SplitHostPort(rest)
	if err != nil {
		return "", "", fmt.Errorf("peers: invalid dns spec %q: %w", rest, err)
	}
	if host == "" {
		return "", "", fmt.Errorf("peers: dns spec %q is missing a host", rest)
	}
	p, err := strconv.Atoi(port)
	if err != nil || p < 1 || p > 65535 {
		return "", "", fmt.Errorf("peers: dns spec %q has an invalid port %q", rest, port)
	}
	return host, port, nil
}
