package relay

import (
	"sync"
	"time"
)

const (
	// hookCallLimit is the most restore check calls for one session and one file in hookWindow.
	hookCallLimit = 6
	hookWindow    = time.Minute
	// hookKeyLimit bounds the memory of the limiter. When the table is full of live entries, a new key is refused.
	hookKeyLimit = 16384
)

// hookEntry holds the times of the last calls of one key in a ring. oldest is the index of the oldest time.
type hookEntry struct {
	at     [hookCallLimit]time.Time
	n      int
	oldest int
}

func (e *hookEntry) newest() time.Time { return e.at[(e.oldest+e.n-1)%hookCallLimit] }

// hookLimiter lets at most hookCallLimit calls in each window pass for one key.
type hookLimiter struct {
	mu        sync.Mutex
	entries   map[string]*hookEntry
	lastSweep time.Time
}

func (l *hookLimiter) allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.entries == nil {
		l.entries = make(map[string]*hookEntry)
		l.lastSweep = now
	}
	if now.Sub(l.lastSweep) >= hookWindow {
		l.sweep(now)
	}
	e := l.entries[key]
	if e == nil {
		if len(l.entries) >= hookKeyLimit {
			l.sweep(now)
		}
		if len(l.entries) >= hookKeyLimit {
			return false
		}
		e = &hookEntry{}
		l.entries[key] = e
	}
	if e.n == hookCallLimit {
		if now.Sub(e.at[e.oldest]) < hookWindow {
			return false
		}
		e.at[e.oldest] = now
		e.oldest = (e.oldest + 1) % hookCallLimit
		return true
	}
	e.at[(e.oldest+e.n)%hookCallLimit] = now
	e.n++
	return true
}

// sweep removes the entries with no call in the last window. The caller holds l.mu.
func (l *hookLimiter) sweep(now time.Time) {
	l.lastSweep = now
	for k, e := range l.entries {
		if now.Sub(e.newest()) >= hookWindow {
			delete(l.entries, k)
		}
	}
}
