// Package peers implements multi-replica awareness for blocknote-wopi.
//
// Each file's collaboration room lives on exactly one replica, the owner,
// picked as a pure function of (fileID, peer set) via rendezvous hashing.
// A replica that accepts a request for a room it does not own reverse-proxies
// it to the owner. Peer membership needs no consensus: a divergent view
// between replicas is tolerated by design (a transient dual owner uses the
// same WOPI lock value, and the save check finds the save of the other
// owner), so discovery here is best-effort, not strongly consistent. A
// replica moves its rooms away only after two polls in sequence give the
// same new set.
package peers

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"sync"
	"sync/atomic"
	"time"
)

// Config configures a Cluster.
type Config struct {
	// DNS is the raw BLOCKNOTE_WOPI_DNS_PEERS value, "<host>:<port>".
	// The cluster is off when no peer source is set. At most one source can be set.
	DNS string
	// Self is this replica's own advertised URL, e.g. "http://10.0.3.7:8080".
	Self string
	// Peers is the raw BLOCKNOTE_WOPI_PEERS value: a comma-separated list of peer URLs. Self must be one of them.
	Peers string
	// PeersFile is the path of a file with one peer URL for each line. The cluster reads it at each poll.
	PeersFile string
	// FakeFile is a test knob: the path of a file with one peer for each line,
	// "host:port" or an http URL. It enables the cluster and has no health probe.
	// An empty line and a line that starts with "#" are ignored.
	FakeFile string
	// Poll is the poll interval. Zero means the default of 5 s.
	Poll time.Duration
}

// Cluster routes a request for a file to the replica that owns it.
type Cluster struct {
	enabled bool
	self    string

	dnsHost string
	dnsPort string

	peersFile    string
	pollInterval time.Duration

	// list is the static or file source. Both go through the health probe of health.
	list         *listSource
	health       *prober
	probeTimeout time.Duration

	resolver  Resolver
	newTicker func(time.Duration) ticker

	// mu guards started, closed, pollCancel, and stopped. Start and Close
	// can run from different goroutines in either order; mu makes each
	// pair member idempotent and race-free regardless of call order.
	mu         sync.Mutex
	started    bool
	closed     bool
	pollCancel context.CancelFunc
	stopped    chan struct{}

	snapshot atomic.Pointer[[]string]

	// subMu guards subscribers. publish calls them outside every other lock.
	subMu                sync.Mutex
	subscribers          []func(oldPeers, newPeers []string)
	pendingSubscribers   []func(newPeers []string)
	unchangedSubscribers []func(peers []string)

	// confirmed is the last set that two polls in sequence gave, and pending is a set that one poll
	// gave and no second poll confirmed. Only the poll loop uses them.
	confirmed    []string
	hasConfirmed bool
	pending      []string

	transport http.RoundTripper

	// proxyOnce builds proxy on first use: one *httputil.ReverseProxy per
	// Cluster, reused across every proxied request instead of allocated
	// per request. See middleware.go.
	proxyOnce sync.Once
	proxy     *httputil.ReverseProxy

	// afterResolve, when set, runs at the end of every resolveOnce call.
	// It exists only so tests can wait for a poll to finish instead of
	// sleeping; production code leaves it nil.
	afterResolve func()
}

// Option configures optional Cluster behavior.
type Option func(*Cluster)

// WithTransport overrides the RoundTripper the reverse-proxy middleware
// uses. Test seam: lets a test dispatch a proxied request without a real
// TCP dial. Defaults to a cloned http.DefaultTransport.
func WithTransport(rt http.RoundTripper) Option {
	return func(c *Cluster) { c.transport = rt }
}

// WithProbeTimeout sets the timeout of one health probe. Test seam: a test then needs no wait of 2 s.
func WithProbeTimeout(d time.Duration) Option {
	return func(c *Cluster) { c.probeTimeout = d }
}

// WithResolver overrides the DNS resolver the poll loop uses. Test seam:
// lets a test inject a fake resolver instead of a real DNS lookup.
// Defaults to net.DefaultResolver.
func WithResolver(r Resolver) Option {
	return func(c *Cluster) { c.resolver = r }
}

// New parses cfg and returns a Cluster. It returns an error for more than one peer source, an
// unparsable DNS spec, peer list, or self URL, a peers file that the first read refuses, and a
// static list without Self. The cluster does not resolve anything yet at this point, so a transient
// DNS outage at boot is never fatal here; Start begins the actual polling.
func New(cfg Config, opts ...Option) (*Cluster, error) {
	if cfg.sourceCount() > 1 {
		return nil, fmt.Errorf("peers: at most one peer source can be set")
	}
	c := &Cluster{enabled: cfg.sourceCount() == 1, probeTimeout: defaultProbeTimeout}
	if c.enabled {
		if err := c.configure(cfg); err != nil {
			return nil, err
		}
	}
	for _, opt := range opts {
		opt(c)
	}
	if c.list != nil {
		c.health = newProber(c.self, c.transport, c.probeTimeout)
	}
	return c, nil
}

func (cfg Config) sourceCount() int {
	n := 0
	for _, set := range []bool{cfg.DNS != "", cfg.FakeFile != "", cfg.Peers != "", cfg.PeersFile != ""} {
		if set {
			n++
		}
	}
	return n
}

func (c *Cluster) configure(cfg Config) error {
	self, err := normalizePeerURL(cfg.Self)
	if err != nil {
		return fmt.Errorf("peers: invalid self URL %q: %w", cfg.Self, err)
	}
	c.self = self
	c.pollInterval = cfg.Poll
	c.resolver = net.DefaultResolver
	c.newTicker = newRealTicker
	c.transport = newTransport()
	empty := []string{}
	c.snapshot.Store(&empty)
	switch {
	case cfg.FakeFile != "":
		c.peersFile = cfg.FakeFile
	case cfg.Peers != "":
		c.list, err = newStaticList(cfg.Peers, self)
	case cfg.PeersFile != "":
		c.list, err = newFileList(cfg.PeersFile, self)
	default:
		// Self does not have to appear in the resolved set. A Kubernetes
		// readiness gate keeps a starting pod out of the headless Service's
		// DNS answer, so a fresh replica can legitimately be missing from
		// every snapshot: it then never wins rendezvous, owns nothing, and
		// proxies every request elsewhere, until it becomes ready.
		c.dnsHost, c.dnsPort, err = parseDNSSpec(cfg.DNS)
	}
	return err
}

// Enabled reports whether multi-replica routing is on.
func (c *Cluster) Enabled() bool {
	return c.enabled
}

// Owner returns the URL of the replica that owns fileID: "" when the
// cluster is disabled, Self when the peer snapshot is empty (serve
// locally rather than fail), otherwise the rendezvous-hash winner. A list source that does not
// hold Self gives "" for an empty snapshot: no replica is live to own the file.
func (c *Cluster) Owner(fileID string) string {
	if !c.Enabled() {
		return ""
	}
	peersList := c.currentSnapshot()
	if len(peersList) == 0 {
		if c.list != nil && c.list.selfMissing.Load() {
			return ""
		}
		return c.self
	}
	return rendezvousOwner(fileID, peersList)
}

// IsSelf reports whether this replica owns fileID. It is always true when
// the cluster is disabled.
func (c *Cluster) IsSelf(fileID string) bool {
	if !c.Enabled() {
		return true
	}
	return c.Owner(fileID) == c.self
}

// Self returns the URL of this replica. It is empty for a disabled cluster.
func (c *Cluster) Self() string {
	return c.self
}

// Peers returns a copy of the peer set that the last poll stored.
func (c *Cluster) Peers() []string {
	return append([]string{}, c.currentSnapshot()...)
}

// OnChange registers fn. The poll loop calls fn with the old and the new set after two polls in
// sequence gave the same set and this set differs from the last confirmed set. A set that one poll
// gave and the next poll took back calls nothing. The first poll counts as confirmed: its old set is
// empty. A failed poll counts as no poll. fn runs on the poll goroutine, in the order of
// registration, and must not block for long.
func (c *Cluster) OnChange(fn func(oldPeers, newPeers []string)) {
	c.subMu.Lock()
	defer c.subMu.Unlock()
	c.subscribers = append(c.subscribers, fn)
}

// OnPending registers fn. The poll loop calls fn each time a poll gives a set that differs from the
// last confirmed set, before a second poll confirms it or takes it back. The same rules as for
// OnChange apply to the goroutine and to the time of fn.
func (c *Cluster) OnPending(fn func(newPeers []string)) {
	c.subMu.Lock()
	defer c.subMu.Unlock()
	c.pendingSubscribers = append(c.pendingSubscribers, fn)
}

// OnUnchanged registers fn. The poll loop calls fn at each poll that gives the confirmed set again, also
// when an earlier poll gave another set that this poll took back. The same rules as for OnChange apply
// to the goroutine and to the time of fn. A replica uses it to move the rooms that it holds and does not
// own after such a flap: OnChange runs for no change of the confirmed set.
func (c *Cluster) OnUnchanged(fn func(peers []string)) {
	c.subMu.Lock()
	defer c.subMu.Unlock()
	c.unchangedSubscribers = append(c.unchangedSubscribers, fn)
}

// WithTicks replaces the poll timer with the channel ticks. Test seam: a test then decides when a poll runs.
func WithTicks(ticks <-chan time.Time) Option {
	return func(c *Cluster) { c.newTicker = func(time.Duration) ticker { return chanTicker{ticks} } }
}

// WithAfterPoll sets fn to run at the end of each poll. Test seam: a test waits for a poll with it.
func WithAfterPoll(fn func()) Option {
	return func(c *Cluster) { c.afterResolve = fn }
}

type chanTicker struct{ c <-chan time.Time }

func (t chanTicker) C() <-chan time.Time { return t.c }
func (t chanTicker) Stop()               {}

func (c *Cluster) currentSnapshot() []string {
	p := c.snapshot.Load()
	if p == nil {
		return nil
	}
	return *p
}

func newTransport() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	// An ALPN-negotiated HTTP/2 connection rejects "Connection: Upgrade", so
	// HTTP/2 to a peer would break the reverse proxy's websocket upgrade.
	// Peer proxy traffic is HTTP/1.1 by design.
	t.ForceAttemptHTTP2 = false
	// A proxy variable of the VM must not catch the probes and the forwards between replicas.
	t.Proxy = nil
	return t
}
