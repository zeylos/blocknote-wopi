package app_test

import (
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/relay/relaytest"
)

// hostRecord is what a page keeps from the last host-version event that it accepted.
type hostRecord struct {
	version  string
	coverPos uint64
	saved    bool
}

// page is a test client that keeps the facts of a real page: the epoch, the instance, the position, the
// host record, and its document. The document is a list of opaque updates. A full state is the text
// "full(" and the sorted updates of the document.
type page struct {
	t        *testing.T
	name     string
	token    string
	in       *instance
	c        *relaytest.Conn
	epoch    string
	instance string
	next     uint64
	rec      *hostRecord
	doc      []string
	// got holds the entries that the server gave since the last WELCOME or RESET.
	got     []string
	welcome relaytest.Welcome
	resets  []relaytest.Reset
	seedReq relaytest.SeedRequest
	events  []hostVersionPayload
	pushN   int
	// discards counts the epoch changes that made the page drop its document.
	discards int
	// sent holds the updates that the page sent as a seed.
	sent []string
}

func (in *instance) newPage(name, token string) *page {
	return &page{t: in.t, name: name, token: token, in: in}
}

func (p *page) addDoc(s string) {
	if !slices.Contains(p.doc, s) {
		p.doc = append(p.doc, s)
	}
}

func (p *page) fullState() string {
	d := slices.Clone(p.doc)
	slices.Sort(d)
	return "full(" + strings.Join(d, "|") + ")"
}

// claim is the JOIN that a page sends: the host version and the unsaved flag follow the rules of the page.
func (p *page) claim() relaytest.JoinOptions {
	o := relaytest.JoinOptions{Token: p.token, Epoch: p.epoch, Instance: p.instance, Next: p.next}
	if p.epoch == "" {
		return o
	}
	if p.rec != nil {
		o.HostVersion = p.rec.version
	}
	o.Unsaved = p.rec == nil || !p.rec.saved || p.next > p.rec.coverPos
	return o
}

func (p *page) join() {
	p.t.Helper()
	p.c = p.in.dial(p.name)
	p.c.JoinWith(p.claim())
}

func (p *page) enter(epoch, instance string, reset bool) {
	if instance != p.instance {
		p.instance, p.rec, p.next = instance, nil, 0
	}
	// A room that waits with no epoch has decided nothing: the page keeps its document.
	if epoch == "" {
		return
	}
	if epoch != p.epoch {
		if p.epoch != "" {
			p.discards++
		}
		p.epoch, p.rec, p.doc, p.next = epoch, nil, nil, 0
	}
	if reset {
		p.rec, p.next = nil, 0
	}
	p.got = nil
}

func (p *page) apply(f any) {
	switch f := f.(type) {
	case relaytest.Welcome:
		p.welcome = f
		p.enter(f.Epoch, f.Instance, false)
	case relaytest.Reset:
		p.resets = append(p.resets, f)
		p.enter(f.Epoch, p.instance, true)
	case relaytest.Entry:
		p.got = append(p.got, string(f.Update))
		p.addDoc(string(f.Update))
		p.next = f.Index + 1
	case relaytest.Synced:
		p.next = f.Next
	case relaytest.Ack:
		p.next = max(p.next, f.Next)
	case relaytest.SeedRequest:
		p.seedReq = f
	case relaytest.Event:
		if f.Name == "host-version" {
			ev := parseHostVersion(p.t, f)
			p.events = append(p.events, ev)
			if ev.Epoch == p.epoch && ev.Instance == p.instance && p.next >= ev.CoverPos {
				p.rec = &hostRecord{version: ev.Version, coverPos: ev.CoverPos, saved: ev.Saved}
			}
		}
	}
}

// pumpFor reads frames, keeps the facts of the page, and returns the first frame of type T that matches.
func pumpFor[T any](p *page, match func(T) bool) T {
	p.t.Helper()
	for {
		f := p.c.Next()
		p.apply(f)
		if v, ok := f.(T); ok && (match == nil || match(v)) {
			return v
		}
	}
}

func (p *page) waitWelcome() relaytest.Welcome {
	p.t.Helper()
	return pumpFor[relaytest.Welcome](p, nil)
}

func (p *page) waitSynced() { p.t.Helper(); pumpFor[relaytest.Synced](p, nil) }

// settle reads the frames that arrive within d.
func (p *page) settle(d time.Duration) {
	p.t.Helper()
	for _, f := range p.c.Collect(d) {
		p.apply(f)
	}
}

// quiet fails the test when a frame arrives within d.
func (p *page) quiet(d time.Duration) { p.t.Helper(); p.c.Quiet(d) }

// edit sends one update and waits for its ACK.
func (p *page) edit(text string) {
	p.t.Helper()
	p.c.Update([]byte(text))
	p.addDoc(text)
	pumpFor[relaytest.Ack](p, nil)
}

// fileSeed answers a SEED_REQUEST of mode 0 with the host file and waits for SYNCED.
func (p *page) fileSeed() {
	p.t.Helper()
	sr := pumpFor[relaytest.SeedRequest](p, nil)
	if sr.Mode != 0 {
		p.t.Fatalf("%s: SEED_REQUEST %+v, want a seed from the file", p.name, sr)
	}
	body := p.in.do(http.MethodGet, "/api/file", p.token, "").Body.String()
	p.doc = []string{body}
	p.c.Update([]byte(body))
	p.c.Seeded()
	p.waitSynced()
}

// restoreSeed answers a SEED_REQUEST of mode 1 with the full state of the document and waits for SYNCED.
// It returns the update that it sent.
func (p *page) restoreSeed() string {
	p.t.Helper()
	sr := pumpFor[relaytest.SeedRequest](p, nil)
	if sr.Mode != 1 {
		p.t.Fatalf("%s: SEED_REQUEST %+v, want a restore seed", p.name, sr)
	}
	state := p.fullState()
	p.c.Update([]byte(state))
	p.c.Seeded()
	p.waitSynced()
	p.sent = append(p.sent, state)
	return state
}

// push sends the file bytes like the syncer of a page, at the position that the page holds.
func (p *page) push(full bool, body string) int {
	p.t.Helper()
	p.pushN++
	target := "/api/file?n=" + strconv.Itoa(p.pushN) + "&pos=" + strconv.FormatUint(p.next, 10) + "&epoch=" + p.epoch
	if full {
		target += "&full=1"
	}
	return p.in.do(http.MethodPut, target, p.token, body).Code
}

// lastEvent returns the newest host-version event that the page read.
func (p *page) lastEvent() hostVersionPayload {
	p.t.Helper()
	if len(p.events) == 0 {
		p.t.Fatalf("%s: no host-version event", p.name)
	}
	return p.events[len(p.events)-1]
}

func (h *harness) putCount() int {
	st, _ := h.host.WOPI().Stats("f-local")
	return st.PutCount
}

func (h *harness) hostVersion() string {
	st, _ := h.host.WOPI().Stats("f-local")
	return st.Version
}

// waitEnded waits until the Manager deleted its room and the relay dropped its room.
func (h *harness) waitEnded(in *instance) {
	h.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		_, held := in.rooms.Document(in.wopiSrc)
		if !held && in.do(http.MethodGet, "/fakewopi/_relay?room=f-local", "", "").Code == http.StatusNotFound {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	h.t.Fatal("the room did not end")
}
