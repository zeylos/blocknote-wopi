package relay

import (
	"bytes"
	"encoding/json"
	"errors"
	"sort"
	"time"
)

// awarenessEntry is one client state of a y-protocols awareness update.
// A nil state means removal and encodes as the JSON text null.
type awarenessEntry struct {
	id, clock uint64
	state     []byte
}

var jsonNull = []byte("null")

var errTooManyEntries = errors.New("relay: too many awareness entries")

// decodeAwareness parses an awareness update with at most maxEntries entries.
// It checks the count before it allocates.
func decodeAwareness(data []byte, maxEntries int) ([]awarenessEntry, error) {
	d := &decoder{b: data}
	n := d.uint()
	if d.err != nil {
		return nil, d.err
	}
	if n > uint64(maxEntries) {
		return nil, errTooManyEntries
	}
	// Each entry needs at least three bytes, so a larger count cannot be true.
	if n > uint64(len(d.b))/3 {
		return nil, errMalformed
	}
	entries := make([]awarenessEntry, 0, n)
	for i := uint64(0); i < n; i++ {
		var e awarenessEntry
		e.id = d.uint()
		e.clock = d.uint()
		s := d.string(len(d.b))
		if d.err != nil {
			return nil, d.err
		}
		e.state = []byte(s)
		entries = append(entries, e)
	}
	d.end()
	if d.err != nil {
		return nil, d.err
	}
	return entries, nil
}

func encodeAwareness(entries []awarenessEntry) []byte {
	b := appendUint(nil, uint64(len(entries)))
	for _, e := range entries {
		b = appendUint(b, e.id)
		b = appendUint(b, e.clock)
		if e.state == nil {
			b = appendBytes(b, jsonNull)
		} else {
			b = appendBytes(b, e.state)
		}
	}
	return b
}

type awarenessUser struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// rewriteAwarenessState replaces the user field with the session identity.
// It returns remove for a null state and ok false for a state to drop.
func rewriteAwarenessState(raw []byte, user awarenessUser, maxBytes int) (out []byte, remove, ok bool) {
	if len(raw) > maxBytes {
		return nil, false, false
	}
	if bytes.Equal(bytes.TrimSpace(raw), jsonNull) {
		return nil, true, true
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, false, false
	}
	u, err := json.Marshal(user)
	if err != nil {
		return nil, false, false
	}
	fields["user"] = u
	out, err = json.Marshal(fields)
	if err != nil || len(out) > maxBytes {
		return nil, false, false
	}
	return out, false, true
}

func sortedAwareness(m map[uint64]awarenessEntry) []awarenessEntry {
	out := make([]awarenessEntry, 0, len(m))
	for _, e := range m {
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].id < out[j].id })
	return out
}

// awarenessBinding ties a client id to the first connection that used it.
type awarenessBinding struct {
	owner *conn
	clock uint64
	state []byte
}

const (
	// maxReservations bounds the client id reservations of one room.
	maxReservations = 1024
	// maxReservationsPerUser bounds the reservations of one user. A user that
	// reaches it loses its own oldest reservation, never the one of another user.
	maxReservationsPerUser = 8
)

type idReservation struct {
	userID string
	until  time.Time
	no     uint64
}

// reserve keeps a client id for its user after the disconnect of its owner.
// When the room holds maxReservations, it adds nothing for a new reservation.
func (r *room) reserve(id uint64, userID string, now time.Time) {
	if r.reserved == nil {
		r.reserved = make(map[uint64]idReservation)
	}
	for k, v := range r.reserved {
		if !now.Before(v.until) {
			delete(r.reserved, k)
		}
	}
	delete(r.reserved, id)
	var own int
	var oldest uint64
	for k, v := range r.reserved {
		if v.userID != userID {
			continue
		}
		if own == 0 || v.no < r.reserved[oldest].no {
			oldest = k
		}
		own++
	}
	if own >= maxReservationsPerUser {
		delete(r.reserved, oldest)
	}
	if len(r.reserved) >= maxReservations {
		return
	}
	r.reserveNo++
	r.reserved[id] = idReservation{userID: userID, until: now.Add(r.rl.cfg.ClientIDReserve), no: r.reserveNo}
}

// claimID tells if c can take a free client id. Another user cannot take a reserved id.
func (r *room) claimID(id uint64, c *conn) bool {
	res, ok := r.reserved[id]
	if !ok {
		return true
	}
	if r.rl.now().Before(res.until) && res.userID != c.claims.UserID {
		return false
	}
	delete(r.reserved, id)
	return true
}

// loadAwareness queues the kept states for a connection that enters the live state.
func (r *room) loadAwareness(c *conn) {
	for id, b := range r.aw {
		if b.state != nil && b.owner != c {
			c.awPending[id] = awarenessEntry{id: id, clock: b.clock, state: b.state}
		}
	}
}

// applyAwareness binds the client ids, keeps the states, and forwards them.
// The caller already rewrote the states: a nil state is a removal.
func (r *room) applyAwareness(c *conn, entries []awarenessEntry) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if c.dead {
		return
	}
	var out []awarenessEntry
	for _, e := range entries {
		b := r.aw[e.id]
		if b != nil && b.owner != c {
			// A newer connection of the same user takes the id of its stale connection.
			// The stale one cannot take it back.
			if b.owner.claims.UserID != c.claims.UserID || c.id < b.owner.id || e.state == nil || len(c.ids) >= r.rl.cfg.MaxClientIDs {
				continue
			}
			delete(b.owner.ids, e.id)
			b.owner = c
			c.ids[e.id] = struct{}{}
		}
		if b == nil {
			if e.state == nil || len(c.ids) >= r.rl.cfg.MaxClientIDs || !r.claimID(e.id, c) {
				continue
			}
			b = &awarenessBinding{owner: c}
			r.aw[e.id] = b
			c.ids[e.id] = struct{}{}
		}
		b.clock, b.state = e.clock, e.state
		out = append(out, e)
	}
	if len(out) > 0 {
		r.fanAwareness(c, out)
	}
}

func (r *room) fanAwareness(from *conn, entries []awarenessEntry) {
	for _, c := range r.order {
		if c == from || !c.welcomed || c.closing || c.toldState != stateLive {
			continue
		}
		for _, e := range entries {
			c.awPending[e.id] = e
		}
		c.signal()
	}
}
