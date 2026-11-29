package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const wait = 5 * time.Second

type tokenVerifier struct{}

// Token format: file;user;name;w|r;expiry in milliseconds from now (optional);editor (optional);session id (optional).
func (tokenVerifier) Verify(raw string) (Claims, error) {
	p := strings.Split(raw, ";")
	if len(p) < 4 {
		return Claims{}, fmt.Errorf("bad token")
	}
	exp := time.Hour
	if len(p) > 4 {
		ms, _ := strconv.Atoi(p[4])
		exp = time.Duration(ms) * time.Millisecond
	}
	c := Claims{FileID: p[0], UserID: p[1], UserName: p[2], CanWrite: p[3] == "w", ExpiresAt: time.Now().Add(exp)}
	if len(p) > 5 {
		c.Editor = p[5]
	}
	if len(p) > 6 {
		c.SessionID = p[6]
	}
	return c, nil
}

func tok(file, user string, write bool) string {
	m := "r"
	if write {
		m = "w"
	}
	return file + ";" + user + ";" + user + ";" + m
}

type harness struct {
	t    *testing.T
	rl   *Relay
	sock string
	http *http.Client
	// counters gives each test connection a higher connection counter than the one before.
	counters atomic.Uint64
}

func newHarness(t *testing.T, mod func(*Config), opts ...Option) *harness {
	t.Helper()
	cfg := DefaultConfig()
	cfg.Editors = map[string]uint64{"ed": 100, "tiptap": 100, "other": 100}
	cfg.PingInterval = time.Hour
	cfg.FrameRate, cfg.FrameBurst = 1e6, 1e6
	cfg.CloseGrace = 300 * time.Millisecond
	if mod != nil {
		mod(&cfg)
	}
	dir, err := os.MkdirTemp("", "rl")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := dir + "/s"
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	rl := New(cfg, tokenVerifier{}, opts...)
	srv := &http.Server{Handler: rl.Handler()}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() {
		rl.Close()
		srv.Close()
	})
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		},
	}}
	return &harness{t: t, rl: rl, sock: sock, http: hc}
}

func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	deadline := time.Now().Add(wait)
	for !f() {
		if time.Now().After(deadline) {
			t.Fatalf("timeout: %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func (h *harness) info(file string) RoomInfo {
	in, _ := h.rl.RoomInfo(file)
	return in
}

// Server frames, decoded for the tests.
type (
	sWelcome struct {
		canWrite bool
		instance string
		gen      uint64
		epoch    string
		state    int
		resume   bool
		stored   uint64
		restore  bool
	}
	sReset struct {
		gen   uint64
		epoch string
		state int
	}
	sState struct {
		k     uint64
		state []byte
	}
	sEntry struct {
		index  uint64
		update []byte
	}
	sSynced      struct{ next uint64 }
	sAck         struct{ seq, next uint64 }
	sStored      struct{ gen, pos uint64 }
	sAwareness   struct{ entries []awarenessEntry }
	sSeedRequest struct{ gen, mode uint64 }
	sSnapRequest struct{ gen, k uint64 }
	sRole        struct{ syncer bool }
	sEvent       struct{ name, payload string }
	sPong        struct{ nonce uint64 }
)

func decodeServerAwarenessFrame(d *decoder) (sAwareness, error) {
	data := d.bytes()
	if d.err != nil {
		return sAwareness{}, d.err
	}
	entries, err := decodeAwareness(data, 1<<20)
	if err != nil {
		return sAwareness{}, err
	}
	return sAwareness{entries}, nil
}

func decodeServerFrame(msg []byte) (any, error) {
	d := &decoder{b: msg}
	var f any
	switch typ := d.uint(); typ {
	case typeWelcome:
		w := sWelcome{}
		w.canWrite = d.uint() == 1
		w.instance = d.string(1 << 10)
		w.gen = d.uint()
		w.epoch = d.string(1 << 10)
		w.state = int(d.uint())
		w.resume = d.uint() == 1
		w.stored = d.uint()
		w.restore = d.uint() == 1
		f = w
	case typeReset:
		r := sReset{}
		r.gen = d.uint()
		r.epoch = d.string(1 << 10)
		r.state = int(d.uint())
		f = r
	case typeState:
		s := sState{}
		s.k = d.uint()
		s.state = d.bytes()
		f = s
	case typeEntry:
		e := sEntry{}
		e.index = d.uint()
		e.update = d.bytes()
		f = e
	case typeSynced:
		f = sSynced{d.uint()}
	case typeAck:
		ack := sAck{seq: d.uint()}
		ack.next = d.uint()
		f = ack
	case typeServerAwareness:
		aw, err := decodeServerAwarenessFrame(d)
		if err != nil {
			return nil, err
		}
		f = aw
	case typeSeedRequest:
		sr := sSeedRequest{gen: d.uint()}
		sr.mode = d.uint()
		f = sr
	case typeSnapshotRequest:
		s := sSnapRequest{}
		s.gen = d.uint()
		s.k = d.uint()
		f = s
	default:
		var ok bool
		if f, ok = decodeServerMisc(d, typ); !ok {
			d.fail()
		}
	}
	d.end()
	if d.err != nil {
		return nil, d.err
	}
	return f, nil
}

// Client frames, encoded for the tests.
type joinOpts struct {
	version  uint64
	token    string
	editor   string
	schema   uint64
	epoch    string
	instance string
	next     uint64
	counter  uint64
	// hostVersion and unsaved are the restore fields of JOIN.
	hostVersion string
	unsaved     uint64
}

func encJoin(o joinOpts) []byte {
	b := appendUint(nil, typeJoin)
	b = appendUint(b, o.version)
	b = appendString(b, o.token)
	b = appendString(b, o.editor)
	b = appendUint(b, o.schema)
	b = appendString(b, o.epoch)
	b = appendString(b, o.instance)
	b = appendUint(b, o.next)
	b = appendUint(b, o.counter)
	b = appendString(b, o.hostVersion)
	return appendUint(b, o.unsaved)
}

func encUpdate(gen, seq uint64, data []byte) []byte {
	b := appendUint(nil, typeUpdate)
	b = appendUint(b, gen)
	b = appendUint(b, seq)
	return appendBytes(b, data)
}

func encAwarenessFrame(data []byte) []byte { return appendBytes(appendUint(nil, typeAwareness), data) }
func encSeeded(gen uint64) []byte          { return appendUint(appendUint(nil, typeSeeded), gen) }
func encPing(n uint64) []byte              { return appendUint(appendUint(nil, typePing), n) }

func encSnapshot(gen, k uint64, state []byte) []byte {
	b := appendUint(nil, typeSnapshot)
	b = appendUint(b, gen)
	b = appendUint(b, k)
	return appendBytes(b, state)
}

func encClientError(code, index uint64, msg string) []byte {
	b := appendUint(nil, typeClientError)
	b = appendUint(b, code)
	b = appendUint(b, index)
	return appendString(b, msg)
}

type client struct {
	t    *testing.T
	ws   *websocket.Conn
	in   chan any
	seq  uint64
	user string
	gen  uint64

	started bool
	closed  chan websocket.StatusCode
}

func (h *harness) dialRaw() *client {
	h.t.Helper()
	return h.dialWith(&websocket.DialOptions{HTTPClient: h.http})
}

func (h *harness) dialWith(o *websocket.DialOptions) *client {
	h.t.Helper()
	o.HTTPClient = h.http
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "ws://relay/ws", o)
	if err != nil {
		h.t.Fatalf("dial: %v", err)
	}
	ws.SetReadLimit(64 << 20)
	c := &client{t: h.t, ws: ws, in: make(chan any, 1<<15), closed: make(chan websocket.StatusCode, 1)}
	h.t.Cleanup(func() { _ = ws.CloseNow() })
	return c
}

// start begins to read frames. A client that never starts is a silent peer.
func (c *client) start() *client {
	if c.started {
		return c
	}
	c.started = true
	go func() {
		for {
			typ, msg, err := c.ws.Read(context.Background())
			if err != nil {
				c.closed <- websocket.CloseStatus(err)
				close(c.in)
				return
			}
			if typ != websocket.MessageBinary {
				c.t.Errorf("server sent a text message")
				continue
			}
			f, err := decodeServerFrame(msg)
			if err != nil {
				c.t.Errorf("bad server frame % x: %v", msg, err)
				continue
			}
			c.in <- f
		}
	}()
	return c
}

func (c *client) send(b []byte) {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	if err := c.ws.Write(ctx, websocket.MessageBinary, b); err != nil {
		c.t.Fatalf("send: %v", err)
	}
}

func (c *client) sendQuiet(b []byte) {
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	_ = c.ws.Write(ctx, websocket.MessageBinary, b)
}

func (c *client) next() any {
	c.t.Helper()
	select {
	case f, ok := <-c.in:
		if !ok {
			c.t.Fatalf("%s: connection closed while a frame was expected", c.user)
		}
		return f
	case <-time.After(wait):
		c.t.Fatalf("%s: timeout while a frame was expected", c.user)
	}
	return nil
}

func expect[T any](c *client) T {
	c.t.Helper()
	f := c.next()
	v, ok := f.(T)
	if !ok {
		var zero T
		c.t.Fatalf("%s: got %T %+v, want %T", c.user, f, f, zero)
	}
	return v
}

func (c *client) quiet(d time.Duration) {
	c.t.Helper()
	select {
	case f, ok := <-c.in:
		if ok {
			c.t.Fatalf("%s: unexpected frame %T %+v", c.user, f, f)
		}
		c.t.Fatalf("%s: unexpected close", c.user)
	case <-time.After(d):
	}
}

func (c *client) waitClose() websocket.StatusCode {
	c.t.Helper()
	c.start()
	deadline := time.After(wait)
	for {
		select {
		case _, ok := <-c.in:
			if !ok {
				return <-c.closed
			}
		case <-deadline:
			c.t.Fatalf("%s: timeout while a close was expected", c.user)
		}
	}
}

func (c *client) wantClose(code websocket.StatusCode) {
	c.t.Helper()
	if got := c.waitClose(); got != code {
		c.t.Fatalf("%s: close code %d, want %d", c.user, got, code)
	}
}

func (c *client) update(data []byte) {
	c.t.Helper()
	c.seq++
	c.send(encUpdate(c.gen, c.seq, data))
}

func (c *client) ackAll(want uint64) {
	c.t.Helper()
	for {
		if a := expect[sAck](c); a.seq == want {
			return
		} else if a.seq > want {
			c.t.Fatalf("%s: ack %d beyond %d", c.user, a.seq, want)
		}
	}
}

func (h *harness) connectOpts(o joinOpts, user string) *client {
	h.t.Helper()
	c := h.dialRaw()
	c.user = user
	if o.version == 0 {
		o.version = protocolVersion
	}
	if o.editor == "" {
		o.editor = "ed"
	}
	if o.schema == 0 {
		o.schema = 1
	}
	if o.counter == 0 {
		o.counter = h.counters.Add(1)
	}
	c.send(encJoin(o))
	return c.start()
}

// connect joins as user and returns the client before WELCOME is read.
func (h *harness) connect(file, user string, write bool) *client {
	h.t.Helper()
	return h.connectOpts(joinOpts{token: tok(file, user, write)}, user)
}

func (h *harness) join(file, user string, write bool) (*client, sWelcome) {
	h.t.Helper()
	c := h.connect(file, user, write)
	w := expect[sWelcome](c)
	c.gen = w.gen
	return c, w
}

// seedRoom joins a writer to an empty room, seeds it with the updates, and waits for SYNCED.
func (h *harness) seedRoom(file, user string, updates ...string) (*client, sWelcome) {
	h.t.Helper()
	c, w := h.join(file, user, true)
	if w.state != 1 {
		h.t.Fatalf("state %d, want waiting", w.state)
	}
	sr := expect[sSeedRequest](c)
	if sr.gen != w.gen {
		h.t.Fatalf("seed request gen %d, welcome gen %d", sr.gen, w.gen)
	}
	for _, u := range updates {
		c.update([]byte(u))
	}
	c.send(encSeeded(c.gen))
	for {
		switch f := c.next().(type) {
		case sAck:
		case sSynced:
			if f.next != uint64(len(updates)) {
				h.t.Fatalf("synced next %d, want %d", f.next, len(updates))
			}
			return c, w
		default:
			h.t.Fatalf("unexpected %T while seeding", f)
		}
	}
}

// joinLive joins to a live room and returns the entries up to SYNCED.
func (h *harness) joinLive(file, user string, write bool) (*client, sWelcome, []sEntry) {
	h.t.Helper()
	c, w := h.join(file, user, write)
	if w.state != 2 {
		h.t.Fatalf("state %d, want live", w.state)
	}
	return c, w, c.replay()
}

func (c *client) replay() []sEntry {
	c.t.Helper()
	var entries []sEntry
	for {
		switch f := c.next().(type) {
		case sEntry:
			entries = append(entries, f)
		case sSynced:
			return entries
		case sState, sAck, sRole:
		default:
			c.t.Fatalf("%s: unexpected %T in replay", c.user, f)
		}
	}
}

// role reads frames until a ROLE frame arrives. It skips ACK and ENTRY frames.
func (c *client) role() sRole {
	c.t.Helper()
	for {
		switch f := c.next().(type) {
		case sRole:
			return f
		case sAck, sEntry:
		default:
			c.t.Fatalf("%s: unexpected %T while a ROLE was expected", c.user, f)
		}
	}
}

func payloads(es []sEntry) []string {
	out := make([]string, len(es))
	for i, e := range es {
		out[i] = string(e.update)
	}
	return out
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func debugLogger(w *syncBuffer) *slog.Logger {
	return slog.New(slog.NewTextHandler(w, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

func awarenessData(entries ...awarenessEntry) []byte { return encodeAwareness(entries) }

func jsonState(t *testing.T, raw []byte) map[string]json.RawMessage {
	t.Helper()
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("state %q: %v", raw, err)
	}
	return m
}

func decodeServerMisc(d *decoder, typ uint64) (any, bool) {
	switch typ {
	case typeRole:
		return sRole{d.uint() == 1}, true
	case typeEvent:
		e := sEvent{}
		e.name = d.string(1 << 10)
		e.payload = d.string(1 << 20)
		return e, true
	case typePong:
		return sPong{d.uint()}, true
	case typeStored:
		st := sStored{gen: d.uint()}
		st.pos = d.uint()
		return st, true
	}
	return nil, false
}
