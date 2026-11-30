package app

import (
	"log/slog"
	"os"
	"strconv"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/config"
	"github.com/zeylos/blocknote-wopi/internal/fakehost"
	"github.com/zeylos/blocknote-wopi/internal/peers"
)

// envFakePeers is a test knob: the path of a file with the peers, one
// "host:port" or URL for each line. The cluster reads it at each poll in place
// of the DNS lookup. It needs a loopback PublicURL. PEER_SELF is the URL of this
// replica; it defaults to PublicURL.
const envFakePeers = "BLOCKNOTE_WOPI_FAKE_PEERS"

// envFakePeersPollMs is the poll interval of the peers file, in milliseconds. The default is 100.
const envFakePeersPollMs = "BLOCKNOTE_WOPI_FAKE_PEERS_POLL_MS"

const defaultFakePeersPoll = 100 * time.Millisecond

func fakePeersConfig(cfg config.Config) (peers.Config, bool) {
	path := os.Getenv(envFakePeers)
	if path == "" {
		return peers.Config{}, false
	}
	if !fakehost.IsLoopbackURL(cfg.PublicURL) {
		slog.Error(envFakePeers+" is refused: PublicURL is not a loopback host", "publicURL", cfg.PublicURL)
		return peers.Config{}, false
	}
	poll := defaultFakePeersPoll
	if raw := os.Getenv(envFakePeersPollMs); raw != "" {
		ms, err := strconv.Atoi(raw)
		if err != nil || ms <= 0 {
			slog.Error(envFakePeersPollMs+" is not a positive integer; ignored", "value", raw)
		} else {
			poll = time.Duration(ms) * time.Millisecond
		}
	}
	self := cfg.PeerSelf
	if self == "" {
		self = cfg.PublicURL
	}
	slog.Warn(envFakePeers+" replaces the DNS peer lookup; development only", "file", path, "self", self)
	return peers.Config{FakeFile: path, Self: self, Poll: poll}, true
}
