package relay

import (
	"strings"
	"testing"
	"time"
)

// awareness reads frames until an AWARENESS frame arrives.
func (c *client) awareness() []awarenessEntry {
	c.t.Helper()
	for {
		switch f := c.next().(type) {
		case sAwareness:
			return f.entries
		case sAck, sEntry, sRole, sSynced:
		default:
			c.t.Fatalf("%s: unexpected %T", c.user, f)
		}
	}
}

func (c *client) sendAwareness(entries ...awarenessEntry) {
	c.t.Helper()
	c.send(encAwarenessFrame(encodeAwareness(entries)))
}

func awRoom(t *testing.T, mod func(*Config)) (*harness, *client, *client) {
	h := newHarness(t, mod)
	a, _ := h.seedRoom("f", "a")
	a.role()
	b, _, _ := h.joinLive("f", "b", true)
	return h, a, b
}

func TestAwarenessIdentityRewrite(t *testing.T) {
	_, a, b := awRoom(t, nil)
	a.sendAwareness(awarenessEntry{id: 100, clock: 1, state: []byte(`{"cursor":5,"user":{"id":"evil","name":"Evil","color":"red"}}`)})
	es := b.awareness()
	if len(es) != 1 || es[0].id != 100 || es[0].clock != 1 {
		t.Fatalf("entries %+v", es)
	}
	m := jsonState(t, es[0].state)
	if string(m["user"]) != `{"id":"a","name":"a"}` || string(m["cursor"]) != "5" {
		t.Fatalf("state %s", es[0].state)
	}
	if _, ok := m["color"]; ok {
		t.Fatal("a field of the forged user stayed")
	}
}

func TestAwarenessClientIDBinding(t *testing.T) {
	h, a, b := awRoom(t, nil)
	a.sendAwareness(awarenessEntry{id: 100, clock: 1, state: []byte(`{"n":"a"}`)})
	b.awareness()
	// b tries to take the id of a, and also removes it. Both are dropped.
	b.sendAwareness(
		awarenessEntry{id: 100, clock: 9, state: []byte(`{"n":"stolen"}`)},
		awarenessEntry{id: 100, clock: 10},
		awarenessEntry{id: 200, clock: 1, state: []byte(`{"n":"b"}`)},
	)
	es := a.awareness()
	if len(es) != 1 || es[0].id != 200 {
		t.Fatalf("entries %+v", es)
	}
	// A late joiner sees the original state of id 100.
	c, _ := h.join("f", "c", false)
	got := c.awareness()
	if len(got) != 2 || got[0].id != 100 || got[1].id != 200 {
		t.Fatalf("kept states %+v", got)
	}
	if m := jsonState(t, got[0].state); string(m["n"]) != `"a"` {
		t.Fatalf("state of 100: %s", got[0].state)
	}
}

func TestAwarenessMaxClientIDs(t *testing.T) {
	_, a, b := awRoom(t, func(c *Config) { c.MaxClientIDs = 2 })
	a.sendAwareness(
		awarenessEntry{id: 1, clock: 1, state: []byte(`{}`)},
		awarenessEntry{id: 2, clock: 1, state: []byte(`{}`)},
	)
	if es := b.awareness(); len(es) != 2 || es[0].id != 1 || es[1].id != 2 {
		t.Fatalf("entries %+v", es)
	}
	a.sendAwareness(awarenessEntry{id: 4, clock: 1, state: []byte(`{}`)}, awarenessEntry{id: 2, clock: 2, state: []byte(`{"x":1}`)})
	if es := b.awareness(); len(es) != 1 || es[0].id != 2 || es[0].clock != 2 {
		t.Fatalf("entries %+v", es)
	}
}

func TestAwarenessRemovalAtDisconnect(t *testing.T) {
	_, a, b := awRoom(t, nil)
	a.sendAwareness(
		awarenessEntry{id: 100, clock: 7, state: []byte(`{}`)},
		awarenessEntry{id: 101, clock: 3, state: []byte(`{}`)},
	)
	b.awareness()
	a.close()
	es := b.awareness()
	if len(es) != 2 || es[0].id != 100 || es[0].clock != 8 || es[1].id != 101 || es[1].clock != 4 {
		t.Fatalf("entries %+v", es)
	}
	for _, e := range es {
		if string(e.state) != "null" {
			t.Fatalf("state %s", e.state)
		}
	}
}

func TestAwarenessNullRemovesAndIDStaysBound(t *testing.T) {
	h, a, b := awRoom(t, nil)
	a.sendAwareness(awarenessEntry{id: 100, clock: 1, state: []byte(`{}`)})
	b.awareness()
	a.sendAwareness(awarenessEntry{id: 100, clock: 2})
	es := b.awareness()
	if len(es) != 1 || string(es[0].state) != "null" || es[0].clock != 2 {
		t.Fatalf("entries %+v", es)
	}
	b.sendAwareness(awarenessEntry{id: 100, clock: 5, state: []byte(`{}`)})
	b.send(encPing(1))
	expectPong(b)
	c, _ := h.join("f", "c", false)
	c.send(encPing(2))
	for {
		switch f := c.next().(type) {
		case sAwareness:
			t.Fatalf("kept state for a removed id: %+v", f.entries)
		case sPong:
			return
		}
	}
}

func expectPong(c *client) {
	c.t.Helper()
	for {
		if _, ok := c.next().(sPong); ok {
			return
		}
	}
}

func TestAwarenessLateJoinerAndReaders(t *testing.T) {
	h, a, _ := awRoom(t, nil)
	r, _, _ := h.joinLive("f", "reader", false)
	r.sendAwareness(awarenessEntry{id: 50, clock: 1, state: []byte(`{"cursor":1}`)})
	es := a.awareness()
	if len(es) != 1 || es[0].id != 50 {
		t.Fatalf("entries %+v", es)
	}
	if m := jsonState(t, es[0].state); string(m["user"]) != `{"id":"reader","name":"reader"}` {
		t.Fatalf("state %s", es[0].state)
	}
	a.sendAwareness(awarenessEntry{id: 60, clock: 1, state: []byte(`{}`)})
	r.awareness()

	late, _ := h.join("f", "late", false)
	got := late.awareness()
	if len(got) != 2 || got[0].id != 50 || got[1].id != 60 {
		t.Fatalf("kept %+v", got)
	}
}

func TestAwarenessIsNotEchoedAndNotSentBeforeSynced(t *testing.T) {
	h, a, b := awRoom(t, nil)
	a.sendAwareness(awarenessEntry{id: 1, clock: 1, state: []byte(`{}`)})
	// Once b has the AWARENESS, the relay has sent it to every other connection, so an echo is already queued for a.
	b.awareness()
	a.send(encPing(2))
	for {
		f := a.next()
		if aw, ok := f.(sAwareness); ok {
			t.Fatalf("echo %+v", aw.entries)
		}
		if _, ok := f.(sPong); ok {
			break
		}
	}
	// A joiner gets AWARENESS only after SYNCED.
	c, _ := h.join("f", "c", false)
	sawSynced := false
	for {
		switch c.next().(type) {
		case sSynced:
			sawSynced = true
		case sAwareness:
			if !sawSynced {
				t.Fatal("AWARENESS before SYNCED")
			}
			return
		}
	}
}

func TestAwarenessSizeCapAndInvalidStates(t *testing.T) {
	_, a, b := awRoom(t, func(c *Config) { c.MaxAwarenessBytes = 64 })
	a.sendAwareness(
		awarenessEntry{id: 1, clock: 1, state: []byte(`{"big":"` + strings.Repeat("x", 100) + `"}`)},
		awarenessEntry{id: 2, clock: 1, state: []byte(`[1,2]`)},
		awarenessEntry{id: 3, clock: 1, state: []byte(`not json`)},
		awarenessEntry{id: 4, clock: 1, state: []byte(`{"ok":1}`)},
	)
	if es := b.awareness(); len(es) != 1 || es[0].id != 4 {
		t.Fatalf("entries %+v", es)
	}
}

func TestAwarenessInSoloRoomIsKeptUntilSynced(t *testing.T) {
	h := newHarness(t, nil)
	r, _ := h.join("f", "r", false)
	r.sendAwareness(awarenessEntry{id: 1, clock: 1, state: []byte(`{}`)})
	r.quiet(30 * time.Millisecond)
	w, _ := h.join("f", "w", true)
	expect[sSeedRequest](w)
	w.send(encSeeded(w.gen))
	if es := w.awareness(); len(es) != 1 || es[0].id != 1 {
		t.Fatalf("entries %+v", es)
	}
}

// A new connection of a user takes the client id that a stale connection of the
// same user still holds. The stale connection loses the id.
func TestClientIDMovesToANewConnectionOfTheSameUser(t *testing.T) {
	h, a, b := awRoom(t, nil)
	b.sendAwareness(awarenessEntry{id: 500, clock: 3, state: []byte(`{"n":"old"}`)})
	a.awareness()

	b2, _, _ := h.joinLive("f", "b", true)
	b2.awareness()
	b2.sendAwareness(
		awarenessEntry{id: 500, clock: 5, state: []byte(`{"n":"new"}`)},
		awarenessEntry{id: 501, clock: 1, state: []byte(`{}`)},
	)
	es := a.awareness()
	if len(es) != 2 || es[0].id != 500 || es[0].clock != 5 || es[1].id != 501 {
		t.Fatalf("entries %+v", es)
	}

	// The stale connection cannot write the id again.
	b.sendAwareness(
		awarenessEntry{id: 500, clock: 9, state: []byte(`{"n":"stale"}`)},
		awarenessEntry{id: 502, clock: 1, state: []byte(`{}`)},
	)
	if es := a.awareness(); len(es) != 1 || es[0].id != 502 {
		t.Fatalf("entries %+v", es)
	}

	// The stale connection leaves. It does not remove the id of the new connection.
	b.close()
	eventually(t, "leave", func() bool { return h.info("f").Conns == 2 })
	b2.sendAwareness(awarenessEntry{id: 503, clock: 1, state: []byte(`{}`)})
	for done := false; !done; {
		for _, e := range a.awareness() {
			if e.id == 500 && e.state == nil {
				t.Fatalf("the stale connection removed the id of the new one: %+v", e)
			}
			done = done || e.id == 503
		}
	}
}

func TestClientIDOfAnotherUserDoesNotMove(t *testing.T) {
	h, a, b := awRoom(t, nil)
	b.sendAwareness(awarenessEntry{id: 500, clock: 3, state: []byte(`{"n":"b"}`)})
	a.awareness()
	evil, _, _ := h.joinLive("f", "evil", true)
	evil.awareness()
	evil.sendAwareness(
		awarenessEntry{id: 500, clock: 9, state: []byte(`{"n":"stolen"}`)},
		awarenessEntry{id: 501, clock: 1, state: []byte(`{}`)},
	)
	if es := a.awareness(); len(es) != 1 || es[0].id != 501 {
		t.Fatalf("entries %+v", es)
	}
}
