package relay

import (
	"fmt"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func collectUpdates(t *testing.T, c *client, want int, wantAck uint64) []sEntry {
	var out []sEntry
	var ack uint64
	for len(out) < want || ack < wantAck {
		switch f := c.next().(type) {
		case sEntry:
			out = append(out, f)
		case sAck:
			if f.seq < ack {
				t.Fatalf("%s: ack %d after %d", c.user, f.seq, ack)
			}
			ack = f.seq
		case sRole:
		default:
			t.Fatalf("%s: unexpected %T", c.user, f)
		}
	}
	return out
}

func checkUpdateOrder(t *testing.T, c *client, es []sEntry) {
	last := map[string]int{}
	var prev int64 = -1
	for _, e := range es {
		if int64(e.index) <= prev {
			t.Fatalf("%s: index %d after %d", c.user, e.index, prev)
		}
		prev = int64(e.index)
		parts := strings.Split(string(e.update), ":")
		n, _ := strconv.Atoi(parts[1])
		if n != last[parts[0]]+1 {
			t.Fatalf("%s: sender %s sent %d after %d", c.user, parts[0], n, last[parts[0]])
		}
		last[parts[0]] = n
	}
}

func TestUpdateOrderUnderConcurrentWriters(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.CompactEntries = 1 << 20; c.CompactBytes = 1 << 30 })
	seeder, _ := h.seedRoom("f", "seeder")
	seeder.close()
	const writers, perWriter = 3, 200

	ws := make([]*client, writers)
	for i := range ws {
		c, _, _ := h.joinLive("f", fmt.Sprintf("w%d", i), true)
		ws[i] = c
	}
	readers := make([]*client, 2)
	for i := range readers {
		c, _, _ := h.joinLive("f", fmt.Sprintf("r%d", i), false)
		readers[i] = c
	}

	var wg sync.WaitGroup
	for i, c := range ws {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := 1; n <= perWriter; n++ {
				c.update([]byte(fmt.Sprintf("%d:%d", i, n)))
			}
		}()
	}
	wg.Wait()

	var r0, r1 []sEntry
	for i, r := range readers {
		es := collectUpdates(t, r, writers*perWriter, 0)
		checkUpdateOrder(t, r, es)
		if i == 0 {
			r0 = es
		} else {
			r1 = es
		}
	}
	if fmt.Sprint(payloads(r0)) != fmt.Sprint(payloads(r1)) {
		t.Fatal("the readers saw different orders")
	}
	for i, c := range ws {
		es := collectUpdates(t, c, (writers-1)*perWriter, perWriter)
		checkUpdateOrder(t, c, es)
		for _, e := range es {
			if strings.HasPrefix(string(e.update), fmt.Sprintf("%d:", i)) {
				t.Fatalf("writer %d got its own entry %q", i, e.update)
			}
		}
	}
	if in := h.info("f"); in.Head != writers*perWriter {
		t.Fatalf("head %d", in.Head)
	}
}

// ackAllLenient reads frames until an ACK with seq want, and checks that ACKs never decrease.
func (c *client) ackAllLenient(want uint64) {
	c.t.Helper()
	var last uint64
	for {
		switch f := c.next().(type) {
		case sAck:
			if f.seq < last {
				c.t.Fatalf("%s: ack %d after %d", c.user, f.seq, last)
			}
			last = f.seq
			if f.seq == want {
				return
			}
		case sEntry, sRole:
		default:
			c.t.Fatalf("%s: unexpected %T", c.user, f)
		}
	}
}

func TestAckIsCumulative(t *testing.T) {
	h := newHarness(t, nil)
	w, _ := h.seedRoom("f", "w")
	w.role()
	for i := 0; i < 50; i++ {
		w.update([]byte("x"))
	}
	var last uint64
	for last < 50 {
		a := expect[sAck](w)
		if a.seq <= last || a.seq > 50 {
			t.Fatalf("ack %d after %d", a.seq, last)
		}
		last = a.seq
	}
}

func TestSenderDoesNotGetOwnEntries(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.seedRoom("f", "a")
	a.role()
	b, _, _ := h.joinLive("f", "b", true)
	a.update([]byte("from-a"))
	b.update([]byte("from-b"))
	// Entry 0 or 1 comes from the other writer only, with its true index.
	ea := a.entry()
	if string(ea.update) != "from-b" {
		t.Fatalf("a got %q", ea.update)
	}
	eb := b.entry()
	if string(eb.update) != "from-a" {
		t.Fatalf("b got %q", eb.update)
	}
	if ea.index+eb.index != 1 {
		t.Fatalf("indexes %d %d", ea.index, eb.index)
	}
}

func TestReaderUpdateIsDropped(t *testing.T) {
	h := newHarness(t, nil)
	w, _ := h.seedRoom("f", "w")
	w.role()
	r, _, _ := h.joinLive("f", "r", false)
	r.update([]byte("illegal"))
	w.update([]byte("legal"))
	if e := r.entry(); e.index != 0 || string(e.update) != "legal" {
		t.Fatalf("entry %+v", e)
	}
	w.ackAllLenient(1)
	w.quiet(50 * time.Millisecond)
	if in := h.info("f"); in.Head != 1 {
		t.Fatalf("head %d", in.Head)
	}
}

func TestReaderViolationsCloseWith4403(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.MaxViolations = 3 })
	h.seedRoom("f", "w")
	r, _, _ := h.joinLive("f", "r", false)
	r.update([]byte("1"))
	r.update([]byte("2"))
	r.update([]byte("3"))
	r.wantClose(4403)
}

func TestWrongGenIsDropped(t *testing.T) {
	h := newHarness(t, nil)
	w, _ := h.seedRoom("f", "w")
	w.role()
	r, _, _ := h.joinLive("f", "r", false)
	w.seq++
	w.send(encUpdate(w.gen+1, w.seq, []byte("stale")))
	w.seq++
	w.send(encUpdate(w.gen-1, w.seq, []byte("stale")))
	w.update([]byte("good"))
	if e := r.entry(); e.index != 0 || string(e.update) != "good" {
		t.Fatalf("entry %+v", e)
	}
	if a := expect[sAck](w); a.seq != 3 {
		t.Fatalf("ack %+v", a)
	}
}

func TestSeqGapClosesWith4400(t *testing.T) {
	h := newHarness(t, nil)
	w, _ := h.seedRoom("f", "w")
	w.send(encUpdate(w.gen, w.seq+2, []byte("gap")))
	w.wantClose(4400)

	w2, _ := h.join("g", "w", true)
	expect[sSeedRequest](w2)
	w2.send(encUpdate(w2.gen, 2, []byte("first is 2")))
	w2.wantClose(4400)

	w3, _ := h.join("h", "w", true)
	expect[sSeedRequest](w3)
	w3.send(encUpdate(w3.gen, 0, []byte("zero")))
	w3.wantClose(4400)

	w4, _, _ := h.joinLive("f", "w4", true)
	w4.update([]byte("1"))
	w4.send(encUpdate(w4.gen, 1, []byte("repeat")))
	w4.wantClose(4400)
}

// entry returns the next ENTRY frame and skips ACK and ROLE frames.
func (c *client) entry() sEntry {
	c.t.Helper()
	for {
		switch f := c.next().(type) {
		case sEntry:
			return f
		case sAck, sRole:
		default:
			c.t.Fatalf("%s: unexpected %T", c.user, f)
		}
	}
}

// The ACK of the old gen must not follow the RESET of the new gen. The test
// holds the room lock, so the writer goroutine cannot send the ACK before the
// reset.
func TestNoAckAfterReset(t *testing.T) {
	h := newHarness(t, nil)
	a, _ := h.seedRoom("f", "a", "s")
	a.role()
	rm := h.rl.findRoom("f")
	rm.mu.Lock()
	for c := range rm.conns {
		c.ackSeq, c.ackDirty = 7, true
	}
	rm.restartSeed()
	rm.mu.Unlock()

	for {
		if r, ok := a.next().(sReset); ok {
			if r.state != 1 {
				t.Fatalf("reset %+v, want state waiting", r)
			}
			break
		}
	}
	expect[sSeedRequest](a)
	a.send(encPing(1))
	expect[sPong](a)
}

// A state change inside one gen (the seed ends) keeps the pending ACK of the
// seeder. The test holds the room lock, so the writer cannot send the ACK first.
func TestAckOfTheSeedSurvivesTheEndOfTheSeed(t *testing.T) {
	h := newHarness(t, nil)
	c, _ := h.join("f", "a", true)
	expect[sSeedRequest](c)
	c.update([]byte("s"))
	c.ackAll(1)
	h.withConn("f", "a", func(cn *conn) {
		rm := h.rl.findRoom("f")
		cn.ackSeq, cn.ackDirty = 2, true
		rm.endSeed(cn, &seededFrame{gen: rm.gen})
		if !cn.ackDirty {
			t.Error("the end of the seed dropped the pending ACK")
		}
	})
	for got := false; !got; {
		if f, ok := c.next().(sAck); ok {
			got = f.seq == 2
		}
	}
}
