package app

import (
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/config"
)

func TestFakeHostModeNeedsALoopbackPublicURLListenAddrAndHostURL(t *testing.T) {
	tests := []struct {
		name         string
		inProcess    string
		external     string
		publicURL    string
		listenAddr   string
		wantEnabled  bool
		wantExternal string
	}{
		{"off", "", "", "http://127.0.0.1:1", "127.0.0.1:8080", false, ""},
		{"in process", "1", "", "http://127.0.0.1:1", "127.0.0.1:8080", true, ""},
		{"in process, public URL", "1", "", "https://blocknote.example.org", "127.0.0.1:8080", false, ""},
		{"external", "", "http://127.0.0.1:2", "http://127.0.0.1:1", "127.0.0.1:8080", true, "http://127.0.0.1:2"},
		{"external, public URL", "", "http://127.0.0.1:2", "https://blocknote.example.org", "127.0.0.1:8080", false, ""},
		{"external, host URL", "", "https://host.example.org", "http://127.0.0.1:1", "127.0.0.1:8080", false, ""},
		{"in process, IPv6 loopback", "1", "", "http://127.0.0.1:1", "[::1]:8080", true, ""},
		{"in process, localhost", "1", "", "http://127.0.0.1:1", "localhost:8080", true, ""},
		{"in process, no host", "1", "", "http://127.0.0.1:1", ":8080", false, ""},
		{"in process, all interfaces", "1", "", "http://127.0.0.1:1", "0.0.0.0:8080", false, ""},
		{"in process, other address", "1", "", "http://127.0.0.1:1", "192.0.2.1:8080", false, ""},
		{"external, no host", "", "http://127.0.0.1:2", "http://127.0.0.1:1", ":8080", false, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv(envFakeHost, tt.inProcess)
			t.Setenv(envFakeHostURL, tt.external)
			got := fakeHostModeFor(tt.publicURL, tt.listenAddr)
			if got.enabled != tt.wantEnabled || got.externalURL != tt.wantExternal {
				t.Fatalf("fakeHostModeFor() = %+v, want enabled %v and external %q", got, tt.wantEnabled, tt.wantExternal)
			}
		})
	}
}

func TestFakePeersConfig(t *testing.T) {
	t.Run("off", func(t *testing.T) {
		t.Setenv(envFakePeers, "")
		if _, ok := fakePeersConfig(config.Config{PublicURL: "http://127.0.0.1:1"}); ok {
			t.Fatal("fakePeersConfig() is on with no file")
		}
	})
	t.Run("refused for a public URL that is not loopback", func(t *testing.T) {
		t.Setenv(envFakePeers, "/tmp/peers")
		if _, ok := fakePeersConfig(config.Config{PublicURL: "https://blocknote.example.org"}); ok {
			t.Fatal("fakePeersConfig() is on for a public URL that is not loopback")
		}
	})
	t.Run("self and poll", func(t *testing.T) {
		t.Setenv(envFakePeers, "/tmp/peers")
		t.Setenv(envFakePeersPollMs, "40")
		got, ok := fakePeersConfig(config.Config{PublicURL: "http://127.0.0.1:1"})
		if !ok || got.FakeFile != "/tmp/peers" || got.Self != "http://127.0.0.1:1" || got.Poll != 40*time.Millisecond {
			t.Fatalf("fakePeersConfig() = %+v, %v", got, ok)
		}
	})
	t.Run("default poll", func(t *testing.T) {
		t.Setenv(envFakePeers, "/tmp/peers")
		t.Setenv(envFakePeersPollMs, "")
		got, _ := fakePeersConfig(config.Config{PublicURL: "http://127.0.0.1:1", PeerSelf: "http://127.0.0.1:5"})
		if got.Poll != defaultFakePeersPoll || got.Self != "http://127.0.0.1:5" {
			t.Fatalf("fakePeersConfig() = %+v", got)
		}
	})
}
