package relay

import (
	"fmt"
	"testing"
	"time"
)

// stored reads frames until a STORED frame arrives. It skips ACK, ENTRY, and ROLE frames.
func (c *client) stored() sStored {
	c.t.Helper()
	for {
		switch f := c.next().(type) {
		case sStored:
			return f
		case sAck, sEntry, sRole:
		default:
			c.t.Fatalf("%s: unexpected %T while STORED was expected", c.user, f)
		}
	}
}

// ack reads frames until an ACK arrives. It skips ENTRY and ROLE frames.
func (c *client) ack() sAck {
	c.t.Helper()
	for {
		switch f := c.next().(type) {
		case sAck:
			return f
		case sEntry, sRole:
		default:
			c.t.Fatalf("%s: unexpected %T while an ACK was expected", c.user, f)
		}
	}
}

// editedRoom returns a live room with one seed update and one edit, so head is 2.
func editedRoom(t *testing.T) (*harness, *client, sWelcome) {
	t.Helper()
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	a.update([]byte("edit"))
	a.ackAll(2)
	return h, a, w
}

func store(h *harness, epoch string, pos uint64, body string, into *string) PushResult {
	return h.rl.IfEdited("f", epoch, pos, func(uint64, string) bool { *into = body; return true })
}

func TestIfEditedKeepsTheFileWithTheHigherPosition(t *testing.T) {
	h, _, w := editedRoom(t)
	var file string
	if got := store(h, w.epoch, 2, "newer", &file); got != PushStored || file != "newer" {
		t.Fatalf("first push = %v, file %q", got, file)
	}
	if got := store(h, w.epoch, 1, "older", &file); got != PushOlder || file != "newer" {
		t.Fatalf("older push = %v, file %q, want PushOlder and the newer file", got, file)
	}
	if in := h.info("f"); in.Stored != 2 {
		t.Fatalf("stored %d, want 2", in.Stored)
	}
}

func TestIfEditedAcceptsTheOlderPushWhenItArrivesFirst(t *testing.T) {
	h, _, w := editedRoom(t)
	var file string
	if got := store(h, w.epoch, 1, "older", &file); got != PushStored {
		t.Fatalf("older push = %v", got)
	}
	if got := store(h, w.epoch, 2, "newer", &file); got != PushStored || file != "newer" {
		t.Fatalf("newer push = %v, file %q", got, file)
	}
}

func TestIfEditedReplacesTheFileAtTheSamePosition(t *testing.T) {
	h, _, w := editedRoom(t)
	var file string
	store(h, w.epoch, 2, "first", &file)
	if got := store(h, w.epoch, 2, "second", &file); got != PushStored || file != "second" {
		t.Fatalf("equal push = %v, file %q, want the replacement", got, file)
	}
}

func TestIfEditedClampsAPositionAboveTheHead(t *testing.T) {
	h, _, w := editedRoom(t)
	var file string
	store(h, w.epoch, 1<<40, "liar", &file)
	if in := h.info("f"); in.Stored != in.Head {
		t.Fatalf("stored %d, head %d, want the clamp", in.Stored, in.Head)
	}
	if got := store(h, w.epoch, 2, "honest", &file); got != PushStored {
		t.Fatalf("honest push = %v, want it accepted", got)
	}
}

func TestIfEditedDoesNotStoreWhenFnFails(t *testing.T) {
	h, a, w := editedRoom(t)
	if got := h.rl.IfEdited("f", w.epoch, 2, func(uint64, string) bool { return false }); got != PushStored {
		t.Fatalf("got %v", got)
	}
	if in := h.info("f"); in.Stored != 0 {
		t.Fatalf("stored %d after a failed store, want 0", in.Stored)
	}
	a.quiet(100 * time.Millisecond)
}

func TestIfEditedNoEditNoWriteHoldsWithAPosition(t *testing.T) {
	h := newHarness(t, nil)
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	if got := h.rl.IfEdited("f", w.epoch, 1, noFn(t)); got != PushUnedited {
		t.Fatalf("got %v, want PushUnedited", got)
	}
	if in := h.info("f"); in.Stored != 0 {
		t.Fatalf("stored %d after an unedited push, want 0", in.Stored)
	}
	a.quiet(100 * time.Millisecond)
}

func TestStoredFrameGoesToAllConnections(t *testing.T) {
	h, a, w := editedRoom(t)
	reader, _, _ := h.joinLive("f", "r", false)
	var file string
	store(h, w.epoch, 2, "x", &file)
	for _, c := range []*client{a, reader} {
		if f := c.stored(); f.gen != w.gen || f.pos != 2 {
			t.Fatalf("%s: %+v", c.user, f)
		}
	}
}

func TestWelcomeCarriesTheStoredPosition(t *testing.T) {
	h, _, w := editedRoom(t)
	var file string
	store(h, w.epoch, 2, "x", &file)
	_, w2, _ := h.joinLive("f", "late", true)
	if w2.stored != 2 {
		t.Fatalf("welcome %+v, want stored 2", w2)
	}
}

func TestANewHistoryResetsTheStoredPosition(t *testing.T) {
	h, a, w := editedRoom(t)
	var file string
	store(h, w.epoch, 2, "x", &file)
	a.stored()
	h.rl.Reseed("f")
	if in := h.info("f"); in.Stored != 0 {
		t.Fatalf("stored %d after a reseed, want 0", in.Stored)
	}
	a.reset()
	a.gen = expect[sSeedRequest](a).gen
	a.update([]byte("seed2"))
	a.send(encSeeded(a.gen))
	a.replay()
	a.update([]byte("edit2"))
	eventually(t, "edited", func() bool { return h.info("f").Edited })
	in := h.info("f")
	if got := store(h, in.Epoch, 0, "new", &file); got != PushStored || file != "new" {
		t.Fatalf("push of the new history = %v, file %q", got, file)
	}
}

func TestAnEmptyRetainedRoomKeepsTheStoredPosition(t *testing.T) {
	h, a, w := editedRoom(t)
	var file string
	store(h, w.epoch, 2, "x", &file)
	a.close()
	eventually(t, "empty", func() bool { return h.info("f").Conns == 0 })
	_, w2, _ := h.joinLive("f", "r", false)
	if w2.stored != 2 {
		t.Fatalf("the history lives while the room lives: stored %d, want 2", w2.stored)
	}
}

func TestAckCarriesTheNextPosition(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.seedRoom("f", "a", "seed")
	a.role()
	b, _, _ := h.joinLive("f", "b", true)
	a.update([]byte("u1"))
	if f := a.ack(); f.seq != 2 || f.next != 2 {
		t.Fatalf("a: %+v, want seq 2 and next 2", f)
	}
	b.update([]byte("u2"))
	if f := b.ack(); f.seq != 1 || f.next != 3 {
		t.Fatalf("b: %+v, want seq 1 and next 3", f)
	}
}

// A client that gets an ACK with next n must have all entries of others below n already.
func TestAckFollowsTheEntriesOfOthersBelowItsNext(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.CompactEntries = 1 << 20; c.CompactBytes = 1 << 30 })
	seeder, _ := h.seedRoom("f", "seeder", "seed")
	seeder.close()
	const writers, perWriter = 3, 100
	ws := make([]*client, writers)
	for i := range ws {
		ws[i], _, _ = h.joinLive("f", fmt.Sprintf("w%d", i), true)
	}
	done := make(chan struct{})
	for i, c := range ws {
		go func() {
			for n := 1; n <= perWriter; n++ {
				c.update([]byte(fmt.Sprintf("%d:%d", i, n)))
			}
			done <- struct{}{}
		}()
	}
	for range ws {
		<-done
	}
	total := 1 + writers*perWriter
	for _, c := range ws {
		checkAckFollowsEntries(t, c, writers, perWriter, total)
	}
}

func checkAckFollowsEntries(t *testing.T, c *client, writers, perWriter, total int) {
	type event struct {
		index uint64
		next  uint64
		ack   bool
	}
	var events []event
	got := map[uint64]bool{}
	var lastSeq uint64
	for len(got) < (writers-1)*perWriter || lastSeq < uint64(perWriter) {
		switch f := c.next().(type) {
		case sEntry:
			got[f.index] = true
			events = append(events, event{index: f.index})
		case sAck:
			lastSeq = f.seq
			events = append(events, event{next: f.next, ack: true})
		case sRole:
		default:
			t.Fatalf("%s: unexpected %T", c.user, f)
		}
	}
	own := map[uint64]bool{}
	for i := uint64(0); i < uint64(total); i++ {
		if !got[i] {
			own[i] = true
		}
	}
	seen := map[uint64]bool{}
	for _, e := range events {
		if !e.ack {
			seen[e.index] = true
			continue
		}
		for i := uint64(1); i < e.next; i++ {
			if !own[i] && !seen[i] {
				t.Fatalf("%s: ACK with next %d came before entry %d", c.user, e.next, i)
			}
		}
	}
}

func TestAckReady(t *testing.T) {
	r := &room{}
	r.log.append(1, []byte("own"))
	r.log.append(2, []byte("other"))
	r.log.append(1, []byte("own"))
	cases := []struct {
		name string
		c    *conn
		want bool
	}{
		{"no delivery", &conn{id: 1, ackNext: 3}, true},
		{"cursor passed", &conn{id: 1, deliver: true, cursor: 3, ackNext: 3}, true},
		{"only own entries ahead", &conn{id: 1, deliver: true, cursor: 2, ackNext: 3}, true},
		{"entry of another ahead", &conn{id: 1, deliver: true, cursor: 0, ackNext: 3}, false},
		{"cursor below floor", &conn{id: 1, deliver: true, cursor: 0, ackNext: 2}, false},
	}
	for _, tc := range cases {
		if tc.name == "cursor below floor" {
			r.log.floor = 1
			r.log.entries = r.log.entries[1:]
		}
		if got := r.ackReady(tc.c); got != tc.want {
			t.Errorf("%s: ackReady = %v, want %v", tc.name, got, tc.want)
		}
	}
}
