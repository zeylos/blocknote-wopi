package relay

import (
	"bytes"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

type syncerRecorder struct {
	mu        sync.Mutex
	sender    map[uint64]string
	snapshots int
	stop      chan struct{}
	wg        sync.WaitGroup
}

func startSyncerRecorder(syncer *client) *syncerRecorder {
	rec := &syncerRecorder{sender: map[uint64]string{}, stop: make(chan struct{})}
	rec.wg.Add(1)
	go func() {
		defer rec.wg.Done()
		for {
			select {
			case <-rec.stop:
				return
			case f, ok := <-syncer.in:
				if !ok {
					return
				}
				switch f := f.(type) {
				case sEntry:
					rec.mu.Lock()
					rec.sender[f.index] = strings.SplitN(string(f.update), ":", 2)[0]
					rec.mu.Unlock()
				case sSnapRequest:
					rec.snapshots++
					syncer.sendQuiet(encSnapshot(f.gen, f.k, []byte("state")))
				}
			}
		}
	}()
	return rec
}

func (rec *syncerRecorder) seen() int {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	return len(rec.sender)
}

func (rec *syncerRecorder) finish() {
	close(rec.stop)
	rec.wg.Wait()
}

func sendAllWriterUpdates(ws []*client, perWriter int) {
	pad := bytes.Repeat([]byte("p"), 4096)
	done := make(chan struct{})
	for i, c := range ws {
		go func() {
			for n := 1; n <= perWriter; n++ {
				c.update(append([]byte(fmt.Sprintf("w%d:%d:", i, n)), pad...))
			}
			done <- struct{}{}
		}()
	}
	for range ws {
		<-done
	}
}

func firstMissingEntry(sender map[uint64]string, name string, covered map[uint64]bool, floor, next uint64) (uint64, bool) {
	for i := uint64(1); i < next; i++ {
		if sender[i] != name && !covered[i] && i >= floor {
			return i, true
		}
	}
	return 0, false
}

// checkAckRuleOfWriter reads the frames of one writer and returns the count of STATE frames.
func checkAckRuleOfWriter(t *testing.T, c *client, name string, sender map[uint64]string, perWriter uint64) int {
	states := 0
	covered := map[uint64]bool{0: true}
	floorSeen := uint64(0)
	var lastSeq uint64
	for lastSeq < perWriter {
		switch f := c.next().(type) {
		case sEntry:
			covered[f.index] = true
		case sState:
			states++
			if f.k > floorSeen {
				floorSeen = f.k
			}
		case sAck:
			lastSeq = f.seq
			if i, missing := firstMissingEntry(sender, name, covered, floorSeen, f.next); missing {
				t.Fatalf("%s: ACK seq %d next %d came before entry %d of %s", name, f.seq, f.next, i, sender[i])
			}
		case sSynced:
			if i, missing := firstMissingEntry(sender, name, covered, floorSeen, f.next); missing {
				t.Fatalf("%s: SYNCED next %d came before entry %d", name, f.next, i)
			}
		case sRole, sSnapRequest, sAwareness:
		default:
			t.Fatalf("%s: unexpected %T", name, f)
		}
	}
	return states
}

// A client that gets ACK(next) holds every entry of others below next,
// through ENTRY frames or a STATE frame. Compaction is on, and one writer does not read
// until the end, so its cursor falls below the floor and it gets STATE.
func TestAckRuleHoldsWithSnapshotsAndASlowWriter(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.CompactEntries = 16; c.CompactBytes = 1 << 30; c.SnapshotTimeout = time.Minute })
	syncer, _ := h.seedRoom("f", "syncer", "seed")
	syncer.role()
	rec := startSyncerRecorder(syncer)

	const writers, perWriter = 3, 300
	ws := make([]*client, writers)
	for i := 1; i < writers; i++ {
		ws[i], _, _ = h.joinLive("f", fmt.Sprintf("w%d", i), true)
	}
	slow := h.dialRaw()
	slow.user = "w0"
	slow.send(encJoin(joinOpts{version: protocolVersion, token: tok("f", "w0", true), editor: "ed", schema: 1, counter: h.counters.Add(1)}))
	slow.gen = h.info("f").Gen
	ws[0] = slow
	// w0 stops reading: its frames stay in the socket buffer and the channel.
	sendAllWriterUpdates(ws, perWriter)
	total := uint64(1 + writers*perWriter)
	eventually(t, "syncer saw all entries", func() bool {
		return uint64(rec.seen()) == total-1
	})
	rec.finish()

	slow.start()
	if w := expect[sWelcome](slow); w.state != 2 {
		t.Fatalf("w0 welcome %+v", w)
	}
	states := 0
	for wi, c := range ws {
		states += checkAckRuleOfWriter(t, c, fmt.Sprintf("w%d", wi), rec.sender, perWriter)
	}
	t.Logf("snapshots %d, STATE frames seen by the writers %d, entries %d", rec.snapshots, states, total)
}
