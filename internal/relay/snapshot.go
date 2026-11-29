package relay

import (
	"time"
)

type snapState struct {
	open  bool
	id    uint64
	k     uint64
	conn  *conn
	timer *time.Timer
}

func (r *room) closeSnapshot() {
	if r.snap.timer != nil {
		r.snap.timer.Stop()
	}
	r.snap = snapState{}
}

// maybeSnapshot sends SNAPSHOT_REQUEST when the log is above a compaction limit.
func (r *room) maybeSnapshot() {
	cfg := &r.rl.cfg
	if r.dead || r.state != stateLive || r.syncer == nil || r.snap.open {
		return
	}
	if len(r.log.entries) <= cfg.CompactEntries && r.log.entryBytes <= cfg.CompactBytes {
		return
	}
	k, gen := r.log.head(), r.gen
	r.snapSeq++
	id := r.snapSeq
	r.snap = snapState{open: true, id: id, k: k, conn: r.syncer}
	r.snap.timer = time.AfterFunc(cfg.SnapshotTimeout, func() { r.snapshotTimedOut(id) })
	r.push(r.syncer, ctlItem{kind: kindSnapshotRequest, frame: encodeSnapshotRequest(gen, k), gated: true, after: k})
}

// snapshotTimedOut handles the timer of request id. A timer of a closed
// request that already waits for the lock finds another id and does nothing.
func (r *room) snapshotTimedOut(id uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dead || !r.snap.open || r.snap.id != id {
		return
	}
	r.rl.log.Warn("snapshot timed out", "file", r.id)
	r.snap = snapState{}
	for _, c := range r.order {
		if c != r.syncer && c.canWrite && c.synced && !c.closing {
			r.setSyncer(c)
			return
		}
	}
}

// snapshot handles SNAPSHOT. A frame that does not match the open request is dropped.
func (r *room) snapshot(c *conn, f *snapshotFrame) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if c.dead || r.state != stateLive || f.gen != r.gen || r.syncer != c ||
		!r.snap.open || r.snap.k != f.k || r.snap.conn != c {
		return
	}
	if len(f.state) > r.rl.cfg.MaxRoomBytes || len(f.state)+r.log.sizeFrom(f.k) > r.rl.cfg.MaxRoomBytes {
		r.rl.log.Warn("snapshot refused: too large", "file", r.id)
		return
	}
	r.closeSnapshot()
	r.log.compact(f.k, f.state)
}
