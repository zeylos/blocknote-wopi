package relay

import (
	"time"
)

// seedTimers holds the two timers of one seed. SeedTimeout restarts at each
// UPDATE of the seeder. SeedDeadline bounds the whole seed. A timer callback
// that already waits for the room lock cannot be stopped, so each callback
// checks a counter that a restart or a stop changes.
type seedTimers struct {
	idle        *time.Timer
	idleSeq     uint64
	deadline    *time.Timer
	deadlineSeq uint64
}

// beginSeed starts a new history with c as the seeder. The caller holds the room lock.
func (r *room) beginSeed(c *conn) {
	r.clearRestoreFailures()
	r.stopSeedTimers()
	r.stopWait()
	r.restore = nil
	r.closeSnapshot()
	r.setSyncer(nil)
	r.gen++
	r.epoch = randomHex(16)
	r.log.reset()
	r.clearStored()
	r.state = stateWaiting
	r.seeder = c
	r.editor, r.schema, r.hasEditor = c.editor, c.schema, true
	if !r.dead {
		r.armSeedTimers()
	}
	r.enforceGate(c)
	r.syncViews()
	if c.welcomed {
		r.push(c, ctlItem{kind: kindSeedRequest, frame: encodeSeedRequest(r.gen, seedFromFile)})
	}
}

func (r *room) armSeedTimers() {
	cfg := &r.rl.cfg
	s := &r.seed
	s.idleSeq++
	idle := s.idleSeq
	s.idle = time.AfterFunc(r.seedIdleTimeout(), func() { r.seedTimedOut(idle, 0, "seed timed out") })
	s.deadlineSeq++
	deadline := s.deadlineSeq
	s.deadline = time.AfterFunc(cfg.SeedDeadline, func() { r.seedTimedOut(0, deadline, "seed deadline passed") })
}

// restartSeedIdle restarts SeedTimeout at an UPDATE of the seeder.
func (r *room) restartSeedIdle() {
	s := &r.seed
	if s.idle == nil {
		return
	}
	s.idleSeq++
	idle := s.idleSeq
	s.idle.Stop()
	s.idle = time.AfterFunc(r.seedIdleTimeout(), func() { r.seedTimedOut(idle, 0, "seed timed out") })
}

// seedIdleTimeout is the time without an UPDATE that a seeder has: a restore seed has less.
func (r *room) seedIdleTimeout() time.Duration {
	if r.restore != nil {
		return r.rl.cfg.RestoreSeedTimeout
	}
	return r.rl.cfg.SeedTimeout
}

func (r *room) stopSeedTimers() {
	s := &r.seed
	if s.idle != nil {
		s.idle.Stop()
		s.idle = nil
	}
	if s.deadline != nil {
		s.deadline.Stop()
		s.deadline = nil
	}
	s.idleSeq++
	s.deadlineSeq++
}

// restartSeed discards the log and seeds again with the first writer, or goes solo.
func (r *room) restartSeed() {
	r.stopSeedTimers()
	r.stopWait()
	r.restore = nil
	r.closeSnapshot()
	r.seeder = nil
	for _, c := range r.order {
		if c.canWrite && !c.closing {
			r.beginSeed(c)
			return
		}
	}
	r.clearRestoreFailures()
	r.setSyncer(nil)
	r.gen++
	r.epoch = ""
	r.log.reset()
	r.clearStored()
	r.state = stateSolo
	r.editor, r.schema, r.hasEditor = "", 0, false
	r.syncViews()
}

// seedTimedOut handles the idle timer (idleSeq set) and the deadline timer (deadlineSeq set).
func (r *room) seedTimedOut(idleSeq, deadlineSeq uint64, why string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dead || r.state != stateWaiting || r.seeder == nil {
		return
	}
	if idleSeq != 0 && idleSeq != r.seed.idleSeq || deadlineSeq != 0 && deadlineSeq != r.seed.deadlineSeq {
		return
	}
	r.rl.log.Warn(why, "file", r.id)
	r.kick(r.seeder, statusTimeout, "seed timeout")
	r.seederLost()
}

// seederLost handles a seeder that left or timed out before SEEDED. A restore seed keeps its epoch.
func (r *room) seederLost() {
	if r.restore != nil {
		r.restoreSeederLost()
		return
	}
	r.restartSeed()
}

func (r *room) seedMode() uint64 {
	if r.restore != nil {
		return seedFromRestore
	}
	return seedFromFile
}

// seeded handles SEEDED. The seeder is a writer, so a reader that sends it breaks a rule.
func (r *room) seeded(c *conn, f *seededFrame) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.endSeed(c, f)
}

// endSeed ends the seed for SEEDED. The caller holds the room lock.
func (r *room) endSeed(c *conn, f *seededFrame) {
	if c.dead || r.state != stateWaiting || r.seeder != c || f.gen != r.gen {
		return
	}
	r.stopSeedTimers()
	r.clearRestoreFailures()
	r.seeder = nil
	rs := r.restore
	r.restore = nil
	if rs != nil && r.rl.onRestored != nil {
		r.rl.onRestored(r.id, r.epoch, rs.version)
	}
	r.state = stateLive
	r.edited = rs != nil && rs.unsaved
	r.skipReset = c
	r.syncViews()
	r.skipReset = nil
	if rs != nil {
		r.setHostVersion(HostVersion{Version: rs.version, Epoch: r.epoch, Instance: r.instance, CoverPos: r.log.head(), Saved: !rs.unsaved})
	} else if sb := r.seedBase; sb != nil && sb.epoch == r.epoch {
		r.setHostVersion(HostVersion{Version: sb.version, Epoch: r.epoch, Instance: r.instance, CoverPos: r.log.head(), Saved: !sb.retained})
	}
	r.seedBase = nil
}
