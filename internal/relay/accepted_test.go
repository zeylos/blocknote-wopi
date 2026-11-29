package relay

import (
	"slices"
	"sync"
	"testing"

	"github.com/coder/websocket"
)

type acceptLog struct {
	mu sync.Mutex
	ev []string
}

func (l *acceptLog) add(s string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.ev = append(l.ev, s)
}

func (l *acceptLog) list() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.ev)
}

func (l *acceptLog) OnJoin(_, user string, _ bool)  { l.add("join " + user) }
func (l *acceptLog) OnLeave(_, user string, _ bool) { l.add("leave " + user) }

type acceptVerifier struct{ log *acceptLog }

func (v acceptVerifier) Verify(raw string) (Claims, error) {
	c, err := tokenVerifier{}.Verify(raw)
	if err != nil {
		return c, err
	}
	c.Accepted = func() Admission {
		v.log.add("accepted " + c.UserID)
		switch c.UserID {
		case "denied":
			return AdmitWOPISrc
		case "denied-editor":
			return AdmitEditor
		}
		return Admit
	}
	return c, nil
}

func acceptHarness(t *testing.T, mod func(*Config)) (*harness, *acceptLog) {
	l := &acceptLog{}
	h := newHarness(t, mod, WithRoomEvents(l), func(r *Relay) { r.verifier = acceptVerifier{log: l} })
	return h, l
}

func TestAcceptedRunsOnceBeforeOnJoin(t *testing.T) {
	h, l := acceptHarness(t, nil)
	c, _ := h.seedRoom("f", "a")
	c.role()
	c.send(encPing(1))
	expect[sPong](c)
	if got, want := l.list(), []string{"accepted a", "join a"}; !slices.Equal(got, want) {
		t.Fatalf("events %v, want %v", got, want)
	}
}

func TestRelayDoesNotKeepTheAcceptedFunction(t *testing.T) {
	h, _ := acceptHarness(t, nil)
	c, _ := h.seedRoom("f", "a")
	c.role()
	c.send(encPing(1))
	expect[sPong](c)
	rm := h.rl.findRoom("f")
	rm.mu.Lock()
	defer rm.mu.Unlock()
	for cn := range rm.conns {
		if cn.claims.Accepted != nil {
			t.Fatal("the connection keeps the Accepted function")
		}
	}
}

func TestAcceptedDoesNotRunForARefusedJoin(t *testing.T) {
	h, l := acceptHarness(t, func(c *Config) { c.MaxConnsPerRoom = 1 })
	first, _ := h.seedRoom("f", "a")
	first.role()
	first.send(encPing(1))
	expect[sPong](first)

	tests := []struct {
		name string
		opts joinOpts
		code websocket.StatusCode
	}{
		{"room full", joinOpts{token: tok("f", "b", true), schema: 1}, 1013},
		{"unknown editor", joinOpts{token: tok("g", "c", true), editor: "nobody", schema: 1}, 4409},
		{"schema zero", joinOpts{token: tok("g", "d", true)}, 4426},
		{"schema too high", joinOpts{token: tok("g", "e", true), schema: 101}, 4426},
		{"unknown version", joinOpts{token: tok("g", "f", true), version: 9, schema: 1}, 4426},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(_ *testing.T) {
			o := tt.opts
			if o.version == 0 {
				o.version = protocolVersion
			}
			if o.editor == "" {
				o.editor = "ed"
			}
			c := h.dialRaw()
			c.user = "x"
			c.send(encJoin(o))
			c.start()
			c.wantClose(tt.code)
		})
	}
	if got, want := l.list(), []string{"accepted a", "join a"}; !slices.Equal(got, want) {
		t.Fatalf("events %v, want %v", got, want)
	}
}

func TestRefusedAdmissionClosesWith4403BeforeTheRoomCountsTheConnection(t *testing.T) {
	h, l := acceptHarness(t, nil)
	first, _ := h.seedRoom("f", "a")
	first.role()
	first.send(encPing(1))
	expect[sPong](first)

	c := h.dialRaw()
	c.user = "denied"
	c.send(encJoin(joinOpts{token: tok("f", "denied", true), version: protocolVersion, editor: "ed", schema: 1}))
	c.start()
	c.wantClose(4403)

	rm := h.rl.findRoom("f")
	rm.mu.Lock()
	n, ordered := len(rm.conns), len(rm.order)
	rm.mu.Unlock()
	if n != 1 || ordered != 1 {
		t.Fatalf("the room counts %d connections and %d ordered, want 1 and 1", n, ordered)
	}
	if got, want := l.list(), []string{"accepted a", "join a", "accepted denied"}; !slices.Equal(got, want) {
		t.Fatalf("events %v, want %v", got, want)
	}
}

func TestRefusedAdmissionReasonSetsTheCloseCode(t *testing.T) {
	tests := []struct {
		user string
		code websocket.StatusCode
	}{
		{"denied", 4403},
		{"denied-editor", 4409},
	}
	for _, tt := range tests {
		t.Run(tt.user, func(t *testing.T) {
			h, _ := acceptHarness(t, nil)
			first, _ := h.seedRoom("f", "a")
			first.role()
			first.send(encPing(1))
			expect[sPong](first)

			c := h.dialRaw()
			c.user = tt.user
			c.send(encJoin(joinOpts{token: tok("f", tt.user, true), version: protocolVersion, editor: "ed", schema: 1}))
			c.start()
			c.wantClose(tt.code)
		})
	}
}
