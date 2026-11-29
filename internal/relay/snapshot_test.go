package relay

import (
	"fmt"
	"testing"
	"time"
)

func (c *client) snapshotRequest() sSnapRequest {
	c.t.Helper()
	for {
		switch f := c.next().(type) {
		case sSnapRequest:
			return f
		case sEntry, sAck, sRole:
		default:
			c.t.Fatalf("%s: unexpected %T", c.user, f)
		}
	}
}

func snapshotHarness(t *testing.T, mod func(*Config)) (*harness, *client, *client) {
	h := newHarness(t, func(c *Config) {
		c.CompactEntries = 5
		if mod != nil {
			mod(c)
		}
	})
	a, _ := h.seedRoom("f", "a")
	a.role()
	b, _, _ := h.joinLive("f", "b", true)
	return h, a, b
}

func readUntilSnapRequest(t *testing.T, a *client) ([]string, sSnapRequest) {
	var seen []string
	for {
		switch f := a.next().(type) {
		case sEntry:
			seen = append(seen, string(f.update))
		case sSnapRequest:
			return seen, f
		default:
			t.Fatalf("unexpected %T", f)
		}
	}
}

func TestSnapshotByEntries(t *testing.T) {
	h, a, b := snapshotHarness(t, nil)
	for i := 0; i < 6; i++ {
		b.update([]byte(fmt.Sprint("e", i)))
	}
	// The syncer gets all entries below k first, then the request.
	seen, req := readUntilSnapRequest(t, a)
	if req.k != 6 || req.gen != a.gen || fmt.Sprint(seen) != "[e0 e1 e2 e3 e4 e5]" {
		t.Fatalf("request %+v after %v", req, seen)
	}
	if !h.info("f").Snapshotting {
		t.Fatal("no open request")
	}
	a.send(encSnapshot(a.gen, 6, []byte("STATE")))
	eventually(t, "compaction", func() bool { in := h.info("f"); return in.Floor == 6 && in.Entries == 0 })
	if in := h.info("f"); in.Head != 6 || in.Snapshotting || in.Bytes != len("STATE") {
		t.Fatalf("info %+v", in)
	}

	checkJoinersAfterCompaction(t, h, b)
}

func checkJoinersAfterCompaction(t *testing.T, h *harness, b *client) {
	c, wc := h.join("f", "c", false)
	if wc.resume {
		t.Fatal("resume")
	}
	if st := expect[sState](c); st.k != 6 || string(st.state) != "STATE" {
		t.Fatalf("state %+v", st)
	}
	if s := expect[sSynced](c); s.next != 6 {
		t.Fatalf("synced %+v", s)
	}
	b.update([]byte("n0"))
	b.update([]byte("n1"))
	if e := c.entry(); e.index != 6 || string(e.update) != "n0" {
		t.Fatalf("entry %+v", e)
	}
	d, _ := h.join("f", "d", false)
	expect[sState](d)
	if es := d.replay(); fmt.Sprint(payloads(es)) != "[n0 n1]" || es[0].index != 6 {
		t.Fatalf("replay %v", payloads(es))
	}
}

func TestSnapshotByBytes(t *testing.T) {
	h, a, b := snapshotHarness(t, func(c *Config) { c.CompactEntries = 1000; c.CompactBytes = 100 })
	b.update(make([]byte, 60))
	b.update(make([]byte, 60))
	req := a.snapshotRequest()
	if req.k != 2 {
		t.Fatalf("k %d", req.k)
	}
	a.send(encSnapshot(a.gen, 2, []byte("S")))
	eventually(t, "floor", func() bool { return h.info("f").Floor == 2 })
}

func TestSnapshotRefusals(t *testing.T) {
	h, a, b := snapshotHarness(t, func(c *Config) { c.MaxRoomBytes = 1000 })
	for i := 0; i < 6; i++ {
		b.update([]byte("x"))
	}
	req := a.snapshotRequest()
	big := make([]byte, 2000)
	// Wrong sender, wrong k, wrong gen, too large: all refused.
	b.send(encSnapshot(b.gen, req.k, []byte("BAD")))
	a.send(encSnapshot(a.gen, req.k-1, []byte("BAD")))
	a.send(encSnapshot(a.gen, req.k+1, []byte("BAD")))
	a.send(encSnapshot(a.gen+1, req.k, []byte("BAD")))
	a.send(encSnapshot(a.gen, req.k, big))
	a.send(encPing(9))
	for {
		if _, ok := a.next().(sPong); ok {
			break
		}
	}
	if in := h.info("f"); in.Floor != 0 {
		t.Fatalf("floor %d after refused snapshots", in.Floor)
	}
}

func TestSnapshotRefusalsKeepRequestOpen(t *testing.T) {
	h, a, b := snapshotHarness(t, nil)
	for i := 0; i < 6; i++ {
		b.update([]byte("x"))
	}
	req := a.snapshotRequest()
	b.send(encSnapshot(b.gen, req.k, []byte("BAD")))
	a.send(encSnapshot(a.gen, req.k-1, []byte("BAD")))
	a.send(encSnapshot(a.gen+1, req.k, []byte("BAD")))
	a.send(encSnapshot(a.gen, req.k, []byte("GOOD")))
	eventually(t, "floor", func() bool { return h.info("f").Floor == req.k })
	c, _ := h.join("f", "c", false)
	if st := expect[sState](c); string(st.state) != "GOOD" {
		t.Fatalf("state %q", st.state)
	}
	// A second answer to the closed request is refused.
	a.send(encSnapshot(a.gen, req.k, []byte("LATE")))
	a.send(encPing(1))
	for {
		if _, ok := a.next().(sPong); ok {
			break
		}
	}
	d, _ := h.join("f", "d", false)
	if st := expect[sState](d); string(st.state) != "GOOD" {
		t.Fatalf("state %q", st.state)
	}
}

func TestSnapshotTimeoutSelectsAnotherSyncer(t *testing.T) {
	h, a, b := snapshotHarness(t, func(c *Config) { c.SnapshotTimeout = 150 * time.Millisecond })
	for i := 0; i < 6; i++ {
		b.update([]byte("x"))
	}
	a.snapshotRequest()
	// a does not answer. The room selects b.
	for {
		if r, ok := a.next().(sRole); ok {
			if r.syncer {
				t.Fatal("a got ROLE 1")
			}
			break
		}
	}
	for {
		if r, ok := b.next().(sRole); ok {
			if !r.syncer {
				t.Fatal("b got ROLE 0")
			}
			break
		}
	}
	if in := h.info("f"); in.SyncerUserID != "b" || in.Snapshotting {
		t.Fatalf("syncer %q, snapshotting %v", in.SyncerUserID, in.Snapshotting)
	}
	// The retry waits for the next UPDATE.
	b.update([]byte("x"))
	req := b.snapshotRequest()
	b.send(encSnapshot(b.gen, req.k, []byte("FROM-B")))
	eventually(t, "floor", func() bool { return h.info("f").Floor == req.k })
}

func TestSnapshotRequestCancelledWhenSyncerLeaves(t *testing.T) {
	h, a, b := snapshotHarness(t, func(c *Config) { c.SnapshotTimeout = time.Hour })
	for i := 0; i < 6; i++ {
		b.update([]byte("x"))
	}
	a.snapshotRequest()
	a.close()
	b.role()
	req := b.snapshotRequest()
	b.send(encSnapshot(b.gen, req.k, []byte("S")))
	eventually(t, "floor", func() bool { return h.info("f").Floor == req.k })
}

func TestSnapshotMayKeepNewerEntries(t *testing.T) {
	h, a, b := snapshotHarness(t, nil)
	for i := 0; i < 6; i++ {
		b.update([]byte("x"))
	}
	req := a.snapshotRequest()
	b.update([]byte("y"))
	b.update([]byte("z"))
	eventually(t, "head", func() bool { return h.info("f").Head == 8 })
	a.send(encSnapshot(a.gen, req.k, []byte("S")))
	eventually(t, "floor", func() bool { return h.info("f").Floor == 6 })
	if in := h.info("f"); in.Entries != 2 {
		t.Fatalf("entries %d", in.Entries)
	}
	c, _ := h.join("f", "c", false)
	expect[sState](c)
	if es := c.replay(); fmt.Sprint(payloads(es)) != "[y z]" {
		t.Fatalf("replay %v", payloads(es))
	}
}

func TestSlowReaderBehindFloorGetsState(t *testing.T) {
	h, a, b := snapshotHarness(t, nil)
	slow := h.dialRaw()
	slow.send(encJoin(joinOpts{version: protocolVersion, token: tok("f", "slow", false), editor: "ed", schema: 1}))
	for i := 0; i < 6; i++ {
		b.update([]byte("x"))
	}
	req := a.snapshotRequest()
	a.send(encSnapshot(a.gen, req.k, []byte("S")))
	eventually(t, "floor", func() bool { return h.info("f").Floor == req.k })
	b.update([]byte("after"))
	eventually(t, "head", func() bool { return h.info("f").Head == 7 })
	slow.start()
	expect[sWelcome](slow)
	// The slow reader may see old entries first. It must end with the state and the new entry in order.
	var last string
	for {
		f := slow.next()
		if e, ok := f.(sEntry); ok && e.index == 6 {
			last = string(e.update)
			break
		}
	}
	if last != "after" {
		t.Fatalf("last %q", last)
	}
}
