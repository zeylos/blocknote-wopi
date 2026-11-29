package peers

import (
	"net/http"
	"testing"
	"time"
)

func TestNewParsesValidDNSSpec(t *testing.T) {
	c, err := New(Config{
		DNS:  "blocknote-wopi-headless:8080",
		Self: "http://10.0.0.1:8080",
	})
	if err != nil {
		t.Fatalf("New() returned an error: %v", err)
	}
	if !c.Enabled() {
		t.Fatal("Enabled() = false, want true")
	}
	if c.dnsHost != "blocknote-wopi-headless" {
		t.Errorf("dnsHost = %q, want %q", c.dnsHost, "blocknote-wopi-headless")
	}
	if c.dnsPort != "8080" {
		t.Errorf("dnsPort = %q, want %q", c.dnsPort, "8080")
	}
	if c.Self() != "http://10.0.0.1:8080" {
		t.Errorf("Self() = %q, want http://10.0.0.1:8080", c.Self())
	}
	if got := c.interval(); got != 5*time.Second {
		t.Errorf("interval() = %v, want the default of 5s", got)
	}
	if c.transport.(*http.Transport).ForceAttemptHTTP2 {
		t.Error("the peer transport must not use HTTP/2")
	}
	for _, self := range []string{"https://10.0.0.1:1/", "  https://10.0.0.1:1  "} {
		c, err := New(Config{DNS: "svc:65535", Self: self, Poll: 3 * time.Second})
		if err != nil {
			t.Fatalf("New(%q) returned an error: %v", self, err)
		}
		if c.Self() != "https://10.0.0.1:1" || c.interval() != 3*time.Second {
			t.Errorf("New(%q): Self() = %q, interval() = %v, want https://10.0.0.1:1 and 3s", self, c.Self(), c.interval())
		}
	}
	fileCluster, err := New(Config{File: "peers", Self: "http://10.0.0.1:1", Poll: 4 * time.Second})
	if err != nil {
		t.Fatalf("New() with a file returned an error: %v", err)
	}
	if fileCluster.interval() != 4*time.Second {
		t.Errorf("interval() with a file = %v, want 4s", fileCluster.interval())
	}
}

func TestNewRejectsDNSSpecWithBadPort(t *testing.T) {
	for _, spec := range []string{"blocknote-wopi-headless:notaport", "blocknote-wopi-headless:0", "blocknote-wopi-headless:65536", ":8080", "blocknote-wopi-headless"} {
		_, err := New(Config{DNS: spec, Self: "http://10.0.0.1:8080"})
		if err == nil {
			t.Errorf("New() must reject the dns spec %q", spec)
		}
	}
}

func TestNewRejectsDNSSpecWithBadSelfURL(t *testing.T) {
	for _, self := range []string{"not-a-url", "ftp://10.0.0.1:1", "http://", "http://10.0.0.1:1/path", "http://10.0.0.1:1?x=1", "http://10.0.0.1:1#frag", ""} {
		_, err := New(Config{DNS: "blocknote-wopi-headless:8080", Self: self})
		if err == nil {
			t.Errorf("New() must reject the self URL %q", self)
		}
	}
}

func TestNewSucceedsForDisabledClusterRegardlessOfSelf(t *testing.T) {
	c, err := New(Config{})
	if err != nil {
		t.Fatalf("New() returned an error: %v", err)
	}
	if c.Enabled() {
		t.Error("Enabled() = true for an empty spec, want false")
	}
	if c.Owner("any-file") != "" || !c.IsSelf("any-file") || c.Self() != "" || len(c.Peers()) != 0 {
		t.Errorf("disabled cluster: Owner() = %q, IsSelf() = %v, Self() = %q, Peers() = %v, want no owner, self, no URL, no peer",
			c.Owner("any-file"), c.IsSelf("any-file"), c.Self(), c.Peers())
	}
}
