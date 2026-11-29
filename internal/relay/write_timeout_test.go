package relay

import (
	"testing"
	"time"
)

func TestWriteTimeoutScalesWithTheSizeOfTheFrame(t *testing.T) {
	base := 30 * time.Second
	for _, tc := range []struct {
		size int
		want time.Duration
	}{
		{0, base},
		{960 << 10, base},
		{1 << 20, 32 * time.Second},
		{writeBytesPerSecond * 30, base},
		{writeBytesPerSecond*30 + writeBytesPerSecond, 31 * time.Second},
		{8 << 20, 256 * time.Second},
		{16 << 20, 512 * time.Second},
		{64 << 20, maxWriteTimeout},
	} {
		if got := writeTimeout(base, tc.size); got != tc.want {
			t.Errorf("writeTimeout(%v, %d) = %v, want %v", base, tc.size, got, tc.want)
		}
	}
}

func TestWriteTimeoutKeepsABaseAboveTheBound(t *testing.T) {
	if got := writeTimeout(time.Hour, 64<<20); got != time.Hour {
		t.Errorf("writeTimeout(1h, 64 MiB) = %v, want 1h", got)
	}
}

func TestSlowWriteOfABigEntryOutlivesTheBaseTimeout(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.CompactEntries, c.CompactBytes = 1<<20, 1<<40
		c.WriteTimeout = 100 * time.Millisecond
	})
	a, _ := h.seedRoom("f", "a", "seed")
	a.role()
	_ = h.slowReader("f")
	bigLog(a, 8)
	time.Sleep(700 * time.Millisecond)
	if in := h.info("f"); in.Readers != 1 {
		t.Fatalf("the reader left during a slow write of a big entry, info %+v", in)
	}
}

func TestPingDoesNotCloseAPeerDuringALongWrite(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		slowConfig(c)
		c.PingInterval = 200 * time.Millisecond
		c.PingTimeout = 400 * time.Millisecond
	})
	a, _ := h.seedRoom("f", "a", "seed")
	a.role()
	_ = h.slowReader("f")
	bigLog(a, 8)
	time.Sleep(1200 * time.Millisecond)
	if in := h.info("f"); in.Readers != 1 {
		t.Fatalf("a ping closed the reader during a long write, info %+v", in)
	}
}
