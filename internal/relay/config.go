package relay

import (
	"maps"
	"time"
)

// Config holds the limits of PROTOCOL.md section 16 and a few transport settings.
// A zero field selects the default value.
type Config struct {
	AuthTimeout time.Duration
	// SeedTimeout restarts at each UPDATE of the seeder. SeedDeadline bounds the whole seed.
	SeedTimeout     time.Duration
	SeedDeadline    time.Duration
	SnapshotTimeout time.Duration
	EmptyRoomTTL    time.Duration
	// ClientIDReserve is how long an awareness client id stays reserved for its user after a disconnect.
	ClientIDReserve time.Duration

	// MaxJoinBytes is the read limit until WELCOME. MaxFrameBytes applies after it.
	MaxJoinBytes    int
	MaxFrameBytes   int
	MaxRoomBytes    int
	MaxEntries      int
	CompactEntries  int
	CompactBytes    int
	MaxConns        int
	MaxConnsPerRoom int
	// MaxConnsPerUser limits the connections of one user in one room. A refused JOIN gets the close code of a full room.
	MaxConnsPerUser   int
	MaxClientIDs      int
	MaxAwarenessBytes int
	MaxViolations     int

	// Editors maps each accepted editor name to its maximum schema. The
	// application sets it. New refuses an empty list.
	Editors map[string]uint64

	// FrameRate is the sustained frames each second for one connection.
	FrameRate float64
	// FrameBurst is the size of the token bucket.
	FrameBurst int

	// WriteTimeout bounds one socket write. A slow peer is closed with 1013.
	WriteTimeout time.Duration
	// CloseGrace is the wait for the close handshake before the relay drops the socket.
	CloseGrace time.Duration
	// PingInterval is the delay between WebSocket pings. PingTimeout is the wait for the pong.
	PingInterval time.Duration
	PingTimeout  time.Duration

	// RestoreWindow is the time after the first request (NoteRequest) in which a room with no epoch waits for a
	// page that can restore its epoch, before it starts a file seed. Zero turns the wait off, also the
	// wait after a refused JOIN. The wait applies only when the relay has a restore check.
	RestoreWindow time.Duration
	// RestoreRefusedWait is the wait after a writer JOIN with an epoch that the restore check refused
	// (default 3 s).
	RestoreRefusedWait time.Duration
	// RestoreCheckTimeout bounds one call of the restore check (default 5 s).
	RestoreCheckTimeout time.Duration
	// RestoreSeedTimeout is SeedTimeout for a restore seed: the seed is one update from the memory of the
	// page, with no file load. Default 10 s. It is never above SeedTimeout.
	RestoreSeedTimeout time.Duration
	// RestoreRetryDelay is the wait before the relay asks the restore check again for a claim that the
	// check could not decide (a host error or a timeout). Default 2 s.
	RestoreRetryDelay time.Duration

	// OriginPatterns are the accepted origin host patterns of the upgrade.
	// An empty list keeps the library default: same origin only.
	OriginPatterns []string
}

// DefaultConfig returns the defaults of PROTOCOL.md section 16.
func DefaultConfig() Config {
	return Config{
		AuthTimeout: 5 * time.Second,
		// The page can parse for 60 s before the first UPDATE of a seed.
		SeedTimeout:       90 * time.Second,
		SeedDeadline:      5 * time.Minute,
		ClientIDReserve:   10 * time.Minute,
		MaxJoinBytes:      16 << 10,
		MaxEntries:        100000,
		MaxConns:          4096,
		SnapshotTimeout:   10 * time.Second,
		EmptyRoomTTL:      30 * time.Second,
		MaxFrameBytes:     16 << 20,
		MaxRoomBytes:      64 << 20,
		CompactEntries:    500,
		CompactBytes:      1 << 20,
		MaxConnsPerRoom:   100,
		MaxConnsPerUser:   10,
		MaxClientIDs:      4,
		MaxAwarenessBytes: 16 << 10,
		MaxViolations:     16,
		FrameRate:         200,
		FrameBurst:        400,
		WriteTimeout:      30 * time.Second,
		CloseGrace:        3 * time.Second,
		PingInterval:      20 * time.Second,
		PingTimeout:       10 * time.Second,

		RestoreRefusedWait:  3 * time.Second,
		RestoreCheckTimeout: 5 * time.Second,
		RestoreSeedTimeout:  10 * time.Second,
		RestoreRetryDelay:   2 * time.Second,
	}
}

func defaultNotPositive[T ~int | ~int64 | ~float64](v *T, d T) {
	if *v <= 0 {
		*v = d
	}
}

func (c Config) withDefaults() Config {
	d := DefaultConfig()
	defaultNotPositive(&c.AuthTimeout, d.AuthTimeout)
	defaultNotPositive(&c.SeedTimeout, d.SeedTimeout)
	defaultNotPositive(&c.SeedDeadline, d.SeedDeadline)
	defaultNotPositive(&c.ClientIDReserve, d.ClientIDReserve)
	defaultNotPositive(&c.MaxJoinBytes, d.MaxJoinBytes)
	defaultNotPositive(&c.MaxEntries, d.MaxEntries)
	defaultNotPositive(&c.MaxConns, d.MaxConns)
	defaultNotPositive(&c.SnapshotTimeout, d.SnapshotTimeout)
	defaultNotPositive(&c.EmptyRoomTTL, d.EmptyRoomTTL)
	defaultNotPositive(&c.MaxFrameBytes, d.MaxFrameBytes)
	defaultNotPositive(&c.MaxRoomBytes, d.MaxRoomBytes)
	defaultNotPositive(&c.CompactEntries, d.CompactEntries)
	defaultNotPositive(&c.CompactBytes, d.CompactBytes)
	defaultNotPositive(&c.MaxConnsPerRoom, d.MaxConnsPerRoom)
	defaultNotPositive(&c.MaxConnsPerUser, d.MaxConnsPerUser)
	defaultNotPositive(&c.MaxClientIDs, d.MaxClientIDs)
	defaultNotPositive(&c.MaxAwarenessBytes, d.MaxAwarenessBytes)
	defaultNotPositive(&c.MaxViolations, d.MaxViolations)
	defaultNotPositive(&c.FrameRate, d.FrameRate)
	defaultNotPositive(&c.FrameBurst, d.FrameBurst)
	defaultNotPositive(&c.WriteTimeout, d.WriteTimeout)
	defaultNotPositive(&c.CloseGrace, d.CloseGrace)
	defaultNotPositive(&c.PingInterval, d.PingInterval)
	defaultNotPositive(&c.PingTimeout, d.PingTimeout)
	defaultNotPositive(&c.RestoreRefusedWait, d.RestoreRefusedWait)
	defaultNotPositive(&c.RestoreCheckTimeout, d.RestoreCheckTimeout)
	defaultNotPositive(&c.RestoreSeedTimeout, d.RestoreSeedTimeout)
	c.RestoreSeedTimeout = min(c.RestoreSeedTimeout, c.SeedTimeout)
	defaultNotPositive(&c.RestoreRetryDelay, d.RestoreRetryDelay)
	c.Editors = maps.Clone(c.Editors)
	return c
}
