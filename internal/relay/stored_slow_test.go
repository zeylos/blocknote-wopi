package relay

import (
	"bytes"
	"testing"
	"time"
)

// A connection whose writer is blocked keeps only the newest STORED frame.
func TestStoredFramesDoNotCloseASlowReader(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.CompactEntries, c.CompactBytes = 1<<20, 1<<40
		c.WriteTimeout = time.Minute
	})
	a, w := h.seedRoom("f", "a", "seed")
	a.role()
	big := bytes.Repeat([]byte("x"), 1<<20)
	for i := 0; i < 8; i++ {
		a.update(big)
	}
	a.ackAll(9)
	slow := h.dialRaw()
	slow.user = "slow"
	slow.send(encJoin(joinOpts{version: protocolVersion, token: tok("f", "r", false), editor: "ed", schema: 1, counter: 1}))
	eventually(t, "slow reader joined", func() bool { return h.info("f").Readers == 1 })
	var file string
	for i := 0; i < 70; i++ {
		if got := store(h, w.epoch, 9, "doc", &file); got != PushStored {
			t.Fatalf("push %d = %v", i, got)
		}
	}
	if in := h.info("f"); in.Readers != 1 {
		t.Fatalf("the reader left after 70 stored pushes, info %+v", in)
	}
	slow.start()
	for {
		f := slow.next()
		if st, ok := f.(sStored); ok && st.pos == 9 {
			break
		}
	}
	if in := h.info("f"); in.Readers != 1 {
		t.Fatalf("the reader left, info %+v", in)
	}
}
