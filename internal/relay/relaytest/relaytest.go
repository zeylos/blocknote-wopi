// Package relaytest is a minimal client of the relay protocol for tests.
// It follows docs/PROTOCOL.md and shares no code with internal/relay, so a
// test that uses it also checks the wire contract.
package relaytest

import (
	"context"
	"errors"
	"net/http"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
)

// joinCounter gives each JOIN a connection counter above all earlier ones, as one page does.
var joinCounter atomic.Uint64

// Timeout bounds each wait of a Conn.
var Timeout = 5 * time.Second

// Values of the state field of WELCOME and RESET.
const (
	StateSolo    = 0
	StateWaiting = 1
	StateLive    = 2
)

// Server frames.
//
//nolint:revive // One group comment cannot name each type.
type (
	Welcome struct {
		CanWrite bool
		Instance string
		Gen      uint64
		Epoch    string
		State    uint64
		Resume   bool
		Stored   uint64
		// Restore is true when this connection is the seeder of a restore seed.
		Restore bool
	}
	Reset struct {
		Gen   uint64
		Epoch string
		State uint64
	}
	State struct {
		K     uint64
		State []byte
	}
	Entry struct {
		Index  uint64
		Update []byte
	}
	Synced    struct{ Next uint64 }
	Ack       struct{ Seq, Next uint64 }
	Stored    struct{ Gen, Pos uint64 }
	Awareness struct{ Data []byte }
	// SeedRequest asks for a seed. Mode is 0 for a seed from the file and 1 for a restore seed.
	SeedRequest     struct{ Gen, Mode uint64 }
	SnapshotRequest struct{ Gen, K uint64 }
	Role            struct{ Syncer bool }
	Event           struct{ Name, Payload string }
	Pong            struct{ Nonce uint64 }
)

// Conn is one WebSocket connection of a test client.
type Conn struct {
	t      testing.TB
	ws     *websocket.Conn
	in     chan any
	closed chan websocket.StatusCode
	seq    uint64

	// Name appears in failure messages.
	Name string
	// Gen is the gen of the last WELCOME, RESET, or SEED_REQUEST that Next returned.
	Gen uint64
	// Epoch is the epoch of the last WELCOME or RESET that Next returned.
	Epoch string
}

// Dial opens a WebSocket to rawURL with hc and starts to read frames.
func Dial(t testing.TB, hc *http.Client, rawURL, name string) *Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), Timeout)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, rawURL, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		t.Fatalf("%s: dial %s: %v", name, rawURL, err)
	}
	ws.SetReadLimit(64 << 20)
	c := &Conn{t: t, ws: ws, in: make(chan any, 1<<12), closed: make(chan websocket.StatusCode, 1), Name: name}
	t.Cleanup(func() { _ = ws.CloseNow() })
	go c.readLoop()
	return c
}

func (c *Conn) readLoop() {
	for {
		typ, msg, err := c.ws.Read(context.Background())
		if err != nil {
			c.closed <- websocket.CloseStatus(err)
			close(c.in)
			return
		}
		if typ != websocket.MessageBinary {
			c.t.Errorf("%s: the server sent a text message", c.Name)
			continue
		}
		f, err := decode(msg)
		if err != nil {
			c.t.Errorf("%s: bad server frame % x: %v", c.Name, msg, err)
			continue
		}
		c.in <- f
	}
}

func (c *Conn) send(b []byte) {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), Timeout)
	defer cancel()
	if err := c.ws.Write(ctx, websocket.MessageBinary, b); err != nil {
		c.t.Fatalf("%s: send: %v", c.Name, err)
	}
}

// Join sends JOIN for a client with no local copy, as editor "md" with schema 1.
func (c *Conn) Join(token string) {
	c.t.Helper()
	c.JoinAs(token, "md", 1)
}

// JoinAs sends JOIN for a client with no local copy.
func (c *Conn) JoinAs(token, editor string, schema uint64) {
	c.t.Helper()
	c.sendJoin(JoinOptions{Token: token, Editor: editor, Schema: schema})
}

// JoinOptions are the fields of JOIN, protocol version 1. An empty Editor means "md" and a zero Schema means 1.
type JoinOptions struct {
	Token    string
	Editor   string
	Schema   uint64
	Epoch    string
	Instance string
	Next     uint64
	// HostVersion is the last host version that the client knows. Unsaved is true when the client
	// holds content that no stored file covers.
	HostVersion string
	Unsaved     bool
}

// JoinWith sends JOIN with the local copy that o describes.
func (c *Conn) JoinWith(o JoinOptions) {
	c.t.Helper()
	if o.Editor == "" {
		o.Editor = "md"
	}
	if o.Schema == 0 {
		o.Schema = 1
	}
	c.sendJoin(o)
}

func (c *Conn) sendJoin(o JoinOptions) {
	c.t.Helper()
	b := appendUint(nil, 1)
	b = appendUint(b, 1)
	b = appendString(b, o.Token)
	b = appendString(b, o.Editor)
	b = appendUint(b, o.Schema)
	b = appendString(b, o.Epoch)
	b = appendString(b, o.Instance)
	b = appendUint(b, o.Next)
	b = appendUint(b, joinCounter.Add(1))
	b = appendString(b, o.HostVersion)
	c.send(appendUint(b, boolUint(o.Unsaved)))
}

// Update sends UPDATE for the current Gen. The seq starts at 1 for each connection.
func (c *Conn) Update(data []byte) {
	c.t.Helper()
	c.seq++
	b := appendUint(nil, 2)
	b = appendUint(b, c.Gen)
	b = appendUint(b, c.seq)
	c.send(appendBytes(b, data))
}

// Seeded sends SEEDED for the current Gen.
func (c *Conn) Seeded() {
	c.t.Helper()
	c.send(appendUint(appendUint(nil, 4), c.Gen))
}

// Next returns the next frame. It fails the test on a close or a timeout.
func (c *Conn) Next() any {
	c.t.Helper()
	select {
	case f, ok := <-c.in:
		if !ok {
			c.t.Fatalf("%s: the connection closed while a frame was expected (code %d)", c.Name, <-c.closed)
		}
		switch v := f.(type) {
		case Welcome:
			c.Gen, c.Epoch = v.Gen, v.Epoch
		case Reset:
			c.Gen, c.Epoch = v.Gen, v.Epoch
		case SeedRequest:
			c.Gen = v.Gen
		}
		return f
	case <-time.After(Timeout):
		c.t.Fatalf("%s: timeout while a frame was expected", c.Name)
	}
	return nil
}

// Expect returns the next frame, which must have the type T.
func Expect[T any](c *Conn) T {
	c.t.Helper()
	f := c.Next()
	v, ok := f.(T)
	if !ok {
		var zero T
		c.t.Fatalf("%s: got %T %+v, want %T", c.Name, f, f, zero)
	}
	return v
}

// Wait skips frames until one has the type T and satisfies match.
func Wait[T any](c *Conn, match func(T) bool) T {
	c.t.Helper()
	for {
		if v, ok := c.Next().(T); ok && (match == nil || match(v)) {
			return v
		}
	}
}

// Quiet fails the test when a frame or a close arrives within d.
func (c *Conn) Quiet(d time.Duration) {
	c.t.Helper()
	select {
	case f, ok := <-c.in:
		if ok {
			c.t.Fatalf("%s: unexpected frame %T %+v", c.Name, f, f)
		}
		c.t.Fatalf("%s: unexpected close", c.Name)
	case <-time.After(d):
	}
}

// Collect returns the frames that arrive within d. It fails the test on a close.
func (c *Conn) Collect(d time.Duration) []any {
	c.t.Helper()
	var out []any
	timer := time.After(d)
	for {
		select {
		case f, ok := <-c.in:
			if !ok {
				c.t.Fatalf("%s: unexpected close (code %d)", c.Name, <-c.closed)
			}
			out = append(out, f)
		case <-timer:
			return out
		}
	}
}

// UntilClose returns each frame up to the close of the socket, and the close code.
func (c *Conn) UntilClose() ([]any, websocket.StatusCode) {
	c.t.Helper()
	var out []any
	deadline := time.After(Timeout)
	for {
		select {
		case f, ok := <-c.in:
			if !ok {
				return out, <-c.closed
			}
			out = append(out, f)
		case <-deadline:
			c.t.Fatalf("%s: timeout while a close was expected", c.Name)
		}
	}
}

// WantClose reads until the server closes the socket and checks the close code.
func (c *Conn) WantClose(code websocket.StatusCode) {
	c.t.Helper()
	deadline := time.After(Timeout)
	for {
		select {
		case _, ok := <-c.in:
			if !ok {
				if got := <-c.closed; got != code {
					c.t.Fatalf("%s: close code %d, want %d", c.Name, got, code)
				}
				return
			}
		case <-deadline:
			c.t.Fatalf("%s: timeout while a close was expected", c.Name)
		}
	}
}

// Close closes the socket without a wait for the peer.
func (c *Conn) Close() { _ = c.ws.CloseNow() }

var errMalformed = errors.New("relaytest: malformed frame")

type reader struct {
	b   []byte
	err error
}

func (r *reader) uint() uint64 {
	var v uint64
	for i := 0; i < 8; i++ {
		if i >= len(r.b) {
			r.err = errMalformed
			return 0
		}
		c := r.b[i]
		v |= uint64(c&0x7f) << (7 * uint(i))
		if c&0x80 == 0 {
			r.b = r.b[i+1:]
			return v
		}
	}
	r.err = errMalformed
	return 0
}

func (r *reader) bytes() []byte {
	n := r.uint()
	if r.err != nil || n > uint64(len(r.b)) {
		r.err = errMalformed
		return nil
	}
	v := append([]byte(nil), r.b[:n]...)
	r.b = r.b[n:]
	return v
}

func (r *reader) string() string {
	b := r.bytes()
	if r.err == nil && !utf8.Valid(b) {
		r.err = errMalformed
	}
	return string(b)
}

func decode(msg []byte) (any, error) {
	r := &reader{b: msg}
	op := r.uint()
	f, ok := decodeState(r, op)
	if !ok {
		f, ok = decodeSignal(r, op)
	}
	if !ok {
		r.err = errMalformed
	}
	if r.err == nil && len(r.b) != 0 {
		r.err = errMalformed
	}
	return f, r.err
}

func decodeState(r *reader, op uint64) (any, bool) {
	switch op {
	case 32:
		w := Welcome{CanWrite: r.uint() == 1}
		w.Instance, w.Gen, w.Epoch = r.string(), r.uint(), r.string()
		w.State, w.Resume = r.uint(), r.uint() == 1
		w.Stored = r.uint()
		w.Restore = r.uint() == 1
		return w, true
	case 33:
		return Reset{Gen: r.uint(), Epoch: r.string(), State: r.uint()}, true
	case 34:
		return State{K: r.uint(), State: r.bytes()}, true
	case 35:
		return Entry{Index: r.uint(), Update: r.bytes()}, true
	case 36:
		return Synced{r.uint()}, true
	case 37:
		return Ack{Seq: r.uint(), Next: r.uint()}, true
	}
	return nil, false
}

func decodeSignal(r *reader, op uint64) (any, bool) {
	switch op {
	case 38:
		return Awareness{r.bytes()}, true
	case 39:
		sr := SeedRequest{Gen: r.uint()}
		sr.Mode = r.uint()
		return sr, true
	case 40:
		return SnapshotRequest{Gen: r.uint(), K: r.uint()}, true
	case 41:
		return Role{r.uint() == 1}, true
	case 42:
		return Event{Name: r.string(), Payload: r.string()}, true
	case 43:
		return Pong{r.uint()}, true
	case 44:
		return Stored{Gen: r.uint(), Pos: r.uint()}, true
	}
	return nil, false
}

func appendUint(b []byte, v uint64) []byte {
	for v >= 0x80 {
		b = append(b, byte(v)|0x80)
		v >>= 7
	}
	return append(b, byte(v))
}

func appendBytes(b, v []byte) []byte {
	return append(appendUint(b, uint64(len(v))), v...)
}

func appendString(b []byte, v string) []byte {
	return append(appendUint(b, uint64(len(v))), v...)
}

func boolUint(v bool) uint64 {
	if v {
		return 1
	}
	return 0
}
