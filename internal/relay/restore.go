package relay

import (
	"context"
	"time"
)

// RestoreRequest is the question of the restore check: can the page that sent this JOIN seed the room
// with its own document?
type RestoreRequest struct {
	// Token is the raw session token of the JOIN. The check must unseal the WOPI token itself.
	Token  string
	FileID string
	// Epoch, Instance, and Next describe the local copy of the page. HostVersion is the last host
	// version that the page knows. Unsaved is true when the page holds content that no stored file covers.
	Epoch, Instance string
	Next            uint64
	HostVersion     string
	Unsaved         bool
}

// RestoreCheck tells the host version that proves a restore, or an empty string when the restore is
// refused. It returns an error when it cannot decide because the host failed (a host error): the claim
// is then not refused, and the relay asks again one time. The relay calls it outside the lock of the room,
// at most RestoreCheckTimeout for each call. A call that does not end in time is an error.
type RestoreCheck func(ctx context.Context, req RestoreRequest) (verifiedVersion string, err error)

// WithRestoreCheck sets the restore check. Without it the relay never restores and never waits.
func WithRestoreCheck(f RestoreCheck) Option {
	return func(r *Relay) { r.restore = f }
}

// WithOnRestored sets the function that the relay calls when a restore seed ends, with the epoch and the
// verified host version. It runs under the lock of the room, so it must do memory work only and must not
// call the Relay.
func WithOnRestored(f func(fileID, epoch, verifiedVersion string)) Option {
	return func(r *Relay) { r.onRestored = f }
}

// restoreClaim holds what a writer JOIN says about the copy of the page.
type restoreClaim struct {
	token       string
	epoch       string
	instance    string
	next        uint64
	hostVersion string
	unsaved     bool
}

// restoreInfo describes the restore seed in progress.
type restoreInfo struct {
	version string
	unsaved bool
}

func (c *conn) request() RestoreRequest {
	cl := c.claim
	return RestoreRequest{
		Token: cl.token, FileID: c.claims.FileID, Epoch: cl.epoch, Instance: cl.instance,
		Next: cl.next, HostVersion: cl.hostVersion, Unsaved: cl.unsaved,
	}
}

// ask runs the restore check for the claim of c with the time limit. It returns the verified version, or an
// empty string. undecided is true when the check failed or did not end in time, and for a connection that
// closed. A session over its hook limit is refused with no call.
func (rl *Relay) ask(c *conn) (version string, undecided bool) {
	if !rl.hooks.allow(c.sessionKey()+"|"+c.claims.FileID, rl.now()) {
		rl.log.Debug("restore check refused: too many calls", "file", c.claims.FileID, "user", c.claims.UserID)
		return "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), rl.cfg.RestoreCheckTimeout)
	defer cancel()
	type answer struct {
		version string
		err     error
	}
	req := c.request()
	out := make(chan answer, 1)
	go func() {
		v, err := rl.restore(ctx, req)
		out <- answer{v, err}
	}()
	select {
	case a := <-out:
		return a.version, a.err != nil
	case <-ctx.Done():
	case <-c.done:
	}
	return "", true
}

// askRestore runs the check for the JOIN of c, only once, and only when the room has no epoch or waits
// for a restore of the epoch of c. It returns false when the connection closed during the call.
func (c *conn) askRestore(rm *room) bool {
	if c.claim == nil || c.rl.restore == nil || c.restoreAsked {
		return true
	}
	if !rm.restoreOpen(c) {
		return true
	}
	c.restoreAsked = true
	c.restoreVersion, c.restoreUndecided = c.rl.ask(c)
	c.restoreOK = c.restoreVersion != ""
	return !c.isDone()
}

// restoreOpen tells whether a restore seed can start now: the room has no epoch, or it waits with no
// seeder for a restore of the epoch of c, and the editor and the schema of c fit the room.
func (r *room) restoreOpen(c *conn) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.dead || r.restoreOpenLocked(c)
}

func (r *room) restoreOpenLocked(c *conn) bool {
	if !r.restoreEligible(c.sessionKey()) {
		return false
	}
	if r.hasEditor && (c.editor != r.editor || c.schema != r.schema) {
		return false
	}
	switch r.state {
	case stateSolo:
		return true
	case stateWaiting:
		if r.seeder != nil {
			return r.replacesRestoreSeeder(c)
		}
		return r.epoch == "" || r.epoch == c.claim.epoch
	}
	return false
}

// replacesRestoreSeeder tells that c has the session of the restore seeder: its JOIN makes the room drop
// that seeder, so the room is open for c when the JOIN is accepted.
func (r *room) replacesRestoreSeeder(c *conn) bool {
	return r.restore != nil && r.epoch == c.claim.epoch && c.claims.SessionID != "" &&
		r.seeder.claims.SessionID == c.claims.SessionID
}

// sessionKey names the session of c. A page that joins again after a failed seed has the same key.
func (c *conn) sessionKey() string {
	if c.claims.SessionID != "" {
		return "s:" + c.claims.SessionID
	}
	return "u:" + c.claims.UserID
}

// clearRestoreFailures forgets the lost restore seeds when a wait ends. The caller holds the room lock.
func (r *room) clearRestoreFailures() {
	r.restoreLost, r.restoreFails = nil, 0
	r.waitExtended = nil
}

const (
	// maxRestoreSeeds is the most restore seeds in one wait. The room starts a file seed after the last one.
	maxRestoreSeeds = 3
	// maxSessionLosses is the number of lost restore seeds after which a session is not asked again in one wait.
	maxSessionLosses = 2
)

// restoreEligible tells whether the session key can be a restore seeder in the present wait. A session with
// no lost seed can, up to the last restore seed. A session with one lost seed can only while no other
// seed was lost: the third restore seed is for a session with no loss.
func (r *room) restoreEligible(key string) bool {
	n := r.restoreLost[key]
	return n == 0 || n == 1 && r.restoreFails < maxSessionLosses
}

// returnWait is the wait for a writer after a lost restore seed or a failed pass. It is longer than the
// largest reconnect delay of a page when the restore window is.
func (r *room) returnWait() time.Duration {
	return max(r.rl.cfg.RestoreRefusedWait, r.rl.cfg.RestoreWindow)
}

// idleWait tells that the room waits for a seeder: it started no seed yet.
func (r *room) idleWait() bool { return r.state == stateWaiting && r.seeder == nil }

// writerArrives handles a writer that joins a room with no seed in progress. The room is solo or in
// the wait for a seeder. The caller holds the room lock.
func (r *room) writerArrives(c *conn) {
	if c.restoreOK && r.restoreOpenLocked(c) {
		r.beginRestoreSeed(c, c.restoreVersion)
		return
	}
	if !r.idleWait() {
		d := r.waitFor(c)
		if d <= 0 {
			r.beginSeed(c)
			return
		}
		r.beginWait(d)
	}
	if c.restoreUndecided && r.restoreOpenLocked(c) {
		r.extendForRetry(c)
		go r.retryClaim(r.waitSeq, c)
	}
}

// extendForRetry moves the end of the open wait to at least the retry delay plus the check timeout from now,
// so that the retry of c can end before the wait. A session moves the end one time in one wait. The caller
// holds the room lock.
func (r *room) extendForRetry(c *conn) {
	key := c.sessionKey()
	if r.waitExtended[key] {
		return
	}
	if r.waitExtended == nil {
		r.waitExtended = make(map[string]bool)
	}
	r.waitExtended[key] = true
	cfg := &r.rl.cfg
	r.extendWait(cfg.RestoreRetryDelay + cfg.RestoreCheckTimeout)
}

// extendWait moves the end of the idle wait to d from now when that is later. The wait keeps its seq.
func (r *room) extendWait(d time.Duration) {
	end := time.Now().Add(d)
	if !r.idleWait() || !end.After(r.waitEnd) {
		return
	}
	if r.waitTimer != nil {
		r.waitTimer.Stop()
	}
	seq := r.waitSeq
	r.waitEnd = end
	r.waitTimer = time.AfterFunc(d, func() { r.waitEnded(seq) })
}

// retryClaim asks the check again, one time, for a claim that the check could not decide. It runs only
// while the wait of seq lasts.
func (r *room) retryClaim(seq uint64, c *conn) {
	t := time.NewTimer(r.rl.cfg.RestoreRetryDelay)
	defer t.Stop()
	select {
	case <-t.C:
	case <-c.done:
		return
	}
	if !r.waitOpen(seq, c) {
		return
	}
	version, _ := r.rl.ask(c)
	r.mu.Lock()
	defer r.mu.Unlock()
	if version != "" && r.waitOpenLocked(seq, c) {
		r.beginRestoreSeed(c, version)
	}
}

func (r *room) waitOpen(seq uint64, c *conn) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.waitOpenLocked(seq, c)
}

func (r *room) waitOpenLocked(seq uint64, c *conn) bool {
	return !r.dead && seq == r.waitSeq && r.idleWait() && !c.dead && !c.closing && r.restoreOpenLocked(c)
}

// waitFor returns how long a room with no epoch waits before it starts a file seed for the writer c. A
// room waits while the restore window is open, for RestoreRefusedWait after a JOIN with an epoch that
// the check refused, and for the retry of the check after a JOIN that the check could not decide.
func (r *room) waitFor(c *conn) time.Duration {
	cfg := &r.rl.cfg
	if r.rl.restore == nil || cfg.RestoreWindow <= 0 {
		return 0
	}
	var d time.Duration
	if left := cfg.RestoreWindow - r.rl.now().Sub(r.rl.windowStart()); left > 0 {
		d = left
	}
	switch {
	case c.joinEpoch == "" || c.restoreOK:
	case c.restoreUndecided:
		d = max(d, cfg.RestoreRetryDelay+cfg.RestoreCheckTimeout)
	default:
		d = max(d, cfg.RestoreRefusedWait)
	}
	return d
}

// beginWait starts the wait for a seeder with no epoch. The caller holds the room lock.
func (r *room) beginWait(d time.Duration) {
	r.clearRestoreFailures()
	r.stopSeedTimers()
	r.closeSnapshot()
	r.setSyncer(nil)
	r.gen++
	r.epoch = ""
	r.log.reset()
	r.clearStored()
	r.restore = nil
	r.state = stateWaiting
	r.seeder = nil
	r.armWait(d)
	r.syncViews()
}

func (r *room) armWait(d time.Duration) {
	r.waitSeq++
	seq := r.waitSeq
	if r.waitTimer != nil {
		r.waitTimer.Stop()
	}
	r.waitEnd = time.Now().Add(d)
	r.waitTimer = time.AfterFunc(d, func() { r.waitEnded(seq) })
}

func (r *room) stopWait() {
	r.waitSeq++
	if r.waitTimer != nil {
		r.waitTimer.Stop()
		r.waitTimer = nil
	}
}

// waitEnded ends the wait for a seeder: the first writer in join order seeds from the file, with a new epoch.
func (r *room) waitEnded(seq uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.dead || seq != r.waitSeq || !r.idleWait() || time.Now().Before(r.waitEnd) {
		return
	}
	r.waitTimer = nil
	r.restartSeed()
}

// beginRestoreSeed starts a seed from the document of c. The room keeps the epoch of c. The caller holds
// the room lock.
func (r *room) beginRestoreSeed(c *conn, version string) {
	r.stopSeedTimers()
	r.stopWait()
	r.closeSnapshot()
	r.setSyncer(nil)
	r.gen++
	r.epoch = c.claim.epoch
	r.log.reset()
	r.clearStored()
	r.state = stateWaiting
	r.seeder = c
	r.restore = &restoreInfo{version: version, unsaved: c.claim.unsaved}
	r.editor, r.schema, r.hasEditor = c.editor, c.schema, true
	if !r.dead {
		r.armSeedTimers()
	}
	r.enforceGate(c)
	r.syncViews()
	if c.welcomed {
		r.push(c, ctlItem{kind: kindSeedRequest, frame: encodeSeedRequest(r.gen, seedFromRestore)})
	}
}

// restoreSeederLost handles the loss of the seeder of a restore seed before SEEDED. The room keeps the
// epoch, drops the log, and waits with no seeder. A session is not asked again after its second lost seed,
// and a room has at most maxRestoreSeeds seeds in one wait. The room starts a file seed with a new epoch
// at once after the third lost seed, and after the second when one session lost both. Otherwise it asks
// the check again for each other writer of the epoch that can still seed. When no writer can pass, the
// file seed starts after returnWait. A pass that does not end waits RestoreSeedTimeout at most. The caller
// holds the room lock.
func (r *room) restoreSeederLost() {
	lost := r.seeder
	r.stopSeedTimers()
	r.closeSnapshot()
	r.seeder = nil
	r.restore = nil
	r.setSyncer(nil)
	r.gen++
	r.log.reset()
	r.clearStored()
	if r.restoreLost == nil {
		r.restoreLost = make(map[string]int)
	}
	r.restoreLost[lost.sessionKey()]++
	r.restoreFails++
	if r.restoreFails >= maxRestoreSeeds || r.restoreFails >= maxSessionLosses && len(r.restoreLost) < maxSessionLosses || r.rl.restore == nil {
		r.restartSeed()
		return
	}
	var cands []*conn
	for _, c := range r.order {
		if c.claim != nil && c.claim.epoch == r.epoch && c.canWrite && !c.closing && !c.dead && r.restoreEligible(c.sessionKey()) {
			cands = append(cands, c)
		}
	}
	if len(cands) == 0 {
		r.armWait(r.returnWait())
	} else {
		r.armWait(r.rl.cfg.RestoreSeedTimeout)
		go r.recheck(r.waitSeq, cands)
	}
	r.syncViews()
}

// recheck asks the restore check for each candidate in turn. The first pass becomes the new seeder.
func (r *room) recheck(seq uint64, cands []*conn) {
	for _, c := range cands {
		if r.recheckOne(seq, c) {
			return
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.dead && seq == r.waitSeq && r.idleWait() {
		r.armWait(r.returnWait())
	}
}

// recheckOne tells that the loop of recheck must stop: the candidate became the seeder or the wait is over.
func (r *room) recheckOne(seq uint64, c *conn) bool {
	version, undecided := r.rl.ask(c)
	if undecided && version == "" && r.retryRecheck(seq, c) {
		version, _ = r.rl.ask(c)
	}
	r.mu.Lock()
	ok := !r.dead && seq == r.waitSeq && r.idleWait()
	if ok && version != "" && !c.dead && !c.closing && r.restoreOpenLocked(c) {
		r.beginRestoreSeed(c, version)
		r.mu.Unlock()
		return true
	}
	r.mu.Unlock()
	return !ok
}

// retryRecheck makes the wait long enough for one more check of an undecided candidate, and waits the retry
// delay. It returns true when the wait is still open and the candidate can be asked again.
func (r *room) retryRecheck(seq uint64, c *conn) bool {
	r.mu.Lock()
	if r.dead || seq != r.waitSeq || !r.idleWait() || r.waitExtended[c.sessionKey()] {
		r.mu.Unlock()
		return false
	}
	r.extendForRetry(c)
	r.mu.Unlock()
	t := time.NewTimer(r.rl.cfg.RestoreRetryDelay)
	defer t.Stop()
	select {
	case <-t.C:
	case <-c.done:
		return false
	}
	return r.waitOpen(seq, c)
}
