package peers

import (
	"context"
	"io"
	"net/http"
	"slices"
	"sync"
	"time"
)

const (
	defaultProbeTimeout = 2 * time.Second
	failuresToLeave     = 2
)

// prober keeps the health state of the listed peers. Only the poll loop uses it.
type prober struct {
	self    string
	client  *http.Client
	timeout time.Duration
	state   map[string]*peerHealth
}

type peerHealth struct {
	in    bool
	fails int
}

func newProber(self string, rt http.RoundTripper, timeout time.Duration) *prober {
	return &prober{
		self:    self,
		timeout: timeout,
		state:   map[string]*peerHealth{},
		client: &http.Client{
			Transport:     rt,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

// filter probes each listed peer except self, in parallel, and returns the sorted peers that are in.
// It returns false when ctx ends: a cancelled probe is not a failed probe.
func (p *prober) filter(ctx context.Context, list []string) ([]string, bool) {
	targets := make([]string, 0, len(list))
	for _, u := range list {
		if u != p.self {
			targets = append(targets, u)
		}
	}
	ok := make([]bool, len(targets))
	var wg sync.WaitGroup
	for i, u := range targets {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ok[i] = p.probe(ctx, u)
		}()
	}
	wg.Wait()
	if ctx.Err() != nil {
		return nil, false
	}

	next := make(map[string]*peerHealth, len(targets))
	for i, u := range targets {
		h := p.state[u]
		if h == nil {
			h = &peerHealth{}
		}
		h.record(ok[i])
		next[u] = h
	}
	p.state = next

	set := make([]string, 0, len(list))
	for _, u := range list {
		if u == p.self || next[u].in {
			set = append(set, u)
		}
	}
	slices.Sort(set)
	return set, true
}

func (h *peerHealth) record(success bool) {
	switch {
	case success:
		h.in, h.fails = true, 0
	case h.in:
		h.fails++
		if h.fails >= failuresToLeave {
			h.in, h.fails = false, 0
		}
	}
}

func (p *prober) probe(ctx context.Context, peer string) bool {
	ctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, peer+"/healthz", nil)
	if err != nil {
		return false
	}
	resp, err := p.client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
	return resp.StatusCode == http.StatusOK
}
