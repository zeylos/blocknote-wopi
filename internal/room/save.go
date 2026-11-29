package room

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

// passPlan holds evaluateRoom's per-pass decisions, computed once under
// m.mu by planPass, plus the roomState fields the dispatch below still
// needs after the unlock.
type passPlan struct {
	versionCheckDue bool
	closeDue        bool
	lockDue         bool
	gcDue           bool
	needRefresh     bool
	logStuck        bool
	haveLock        bool
	lockValue       string
	wopiSrc         string
	fileID          string
	// timeout bounds the WOPI calls of the pass. It grows with the bytes of a room that packs a host file.
	timeout time.Duration
}

// planPass computes evaluateRoom's due-ness for rs under m.mu. It must
// never make a WOPI call itself, so evaluateRoom's dispatch below is free
// to run every call outside the lock.
func (m *Manager) planPass(rs *roomState, now time.Time) passPlan {
	m.mu.Lock()
	m.pruneTokensLocked(rs, now)
	live := m.roomLiveLocked(rs, now)
	closeDue := rs.closing && !now.Before(rs.closeAt)
	versionCheckDue, needRefresh := m.versionCheckPlanLocked(rs, now, live, closeDue)
	// Acquire a lock as soon as a writable session is known, instead of
	// waiting for the room's first save to come due (up to
	// ServerSaveInterval, or forever for a room nobody ever dirties). No
	// network call happens here; this only decides whether evaluateRoom's
	// own steps below should try.
	lockDue := !rs.haveLock && !rs.conflict && !closeDue && len(rs.tokenLadder(now)) > 0 && !now.Before(rs.nextLockAttemptAt)
	gcDue := m.idleGCPlanLocked(rs, now, live)
	logStuck := m.stuckConflictPlanLocked(rs, now)

	timeout := callTimeout
	if rs.packer != nil {
		size := int64(len(rs.document)) + rs.assets.Bytes()
		if !rs.assets.Loaded() {
			size += rs.packer.HostLimit()
		}
		timeout = max(timeout, wopiclient.TransferTimeout(size))
	}
	plan := passPlan{
		timeout:         timeout,
		versionCheckDue: versionCheckDue,
		closeDue:        closeDue,
		lockDue:         lockDue,
		gcDue:           gcDue,
		needRefresh:     needRefresh,
		logStuck:        logStuck,
		haveLock:        rs.haveLock,
		lockValue:       rs.lockValue,
		wopiSrc:         rs.wopiSrc,
		fileID:          rs.fileID,
	}
	m.mu.Unlock()
	return plan
}

// versionCheckPlanLocked decides whether this pass must run checkVersion,
// and whether the lock is due for its periodic REFRESH_LOCK. The caller
// must hold m.mu.
func (m *Manager) versionCheckPlanLocked(rs *roomState, now time.Time, live, closeDue bool) (versionCheckDue, needRefresh bool) {
	versionCheckDue = rs.pendingVersionCheck
	needRefresh = rs.haveLock && !rs.conflict && live && now.Sub(rs.lastLockAt) >= m.timings.LockRefresh &&
		!now.Before(rs.nextLockAttemptAt)
	if needRefresh {
		versionCheckDue = true // A lock refresh also runs a version check.
	}
	if rs.keep.active {
		// expectedVersion is stale after a "keep" resolve. The check before the save compares the version that the user saw.
		versionCheckDue = false
	}
	// Clear pendingVersionCheck only on the path below that actually runs
	// checkVersion for it: a room that is closeDue this pass skips the
	// check entirely (see below), so a pending check must survive to a
	// later pass instead of being silently dropped here.
	if versionCheckDue && !closeDue {
		rs.pendingVersionCheck = false
	}
	return versionCheckDue, needRefresh
}

// idleGCPlanLocked tracks how long rs has had nothing live, dirty, or
// closing about it, so the sweep below can GC a room that never gets a
// clean OnLeave. The caller must hold m.mu.
func (m *Manager) idleGCPlanLocked(rs *roomState, now time.Time, live bool) bool {
	idle := !live && !rs.dirty && !rs.closing
	if idle {
		if rs.idleSince.IsZero() {
			rs.idleSince = now
		}
	} else {
		rs.idleSince = time.Time{}
	}
	return idle && now.Sub(rs.idleSince) >= gcIdleTimeout
}

// stuckConflictPlanLocked tracks how long a conflicted room has sat dirty
// with no live users, for the once-per-hour visibility log. The caller
// must hold m.mu.
func (m *Manager) stuckConflictPlanLocked(rs *roomState, now time.Time) bool {
	stuckConflict := rs.conflict && rs.dirty && rs.liveUserCount == 0
	logStuck := stuckConflict && (rs.lastStuckLogAt.IsZero() || now.Sub(rs.lastStuckLogAt) >= stuckConflictLogInterval)
	if logStuck {
		rs.lastStuckLogAt = now
	}
	return logStuck
}

// evaluateRoom is the background loop's per-room decision point. It reads
// rs's due-ness under m.mu, releases the lock before making any WOPI
// call, and re-checks state that a concurrent Observe/PutDocument/OnJoin/
// OnLeave call, or an earlier step in this same pass, could have changed.
func (m *Manager) evaluateRoom(rs *roomState) {
	m.mu.Lock()
	handedOff := rs.handedOff
	m.mu.Unlock()
	if handedOff {
		return
	}
	now := m.clock.Now()

	plan := m.planPass(rs, now)

	if plan.logStuck {
		slog.Warn("room: conflicted room stuck dirty with no live users; retaining the unsaved document",
			"wopiSrc", plan.wopiSrc, "fileID", plan.fileID)
	}

	// Both must run every pass, including one that takes an early return
	// below: a closing or about-to-be-GC'd room should still warn about
	// an expiring token and still push a client-facing state change, not
	// go silent on its way out.
	m.checkTokenExpiry(rs, now)
	defer m.notifyState(rs)

	ctx, cancel := context.WithTimeout(context.Background(), plan.timeout)
	defer cancel()

	if plan.gcDue {
		m.gcRoom(ctx, rs, plan.haveLock, plan.lockValue)
		return
	}

	if plan.versionCheckDue && !plan.closeDue {
		m.checkVersion(ctx, rs, now)
	}

	if plan.closeDue {
		m.performClose(ctx, rs, now)
		return
	}

	if plan.needRefresh {
		m.mu.Lock()
		stillOK := !rs.conflict
		m.mu.Unlock()
		if stillOK {
			m.refreshLock(ctx, rs, now)
		}
	} else if plan.lockDue {
		m.mu.Lock()
		ladder := rs.tokenLadder(now)
		m.mu.Unlock()
		if len(ladder) > 0 {
			if err := m.ensureLocked(ctx, rs, ladder[0].token, now); err != nil {
				slog.Warn("room: eager lock acquisition failed", "wopiSrc", plan.wopiSrc, "error", err)
				m.recordLockFailure(rs, now, false)
			}
		}
	}

	m.mu.Lock()
	saveDue := m.saveDueLocked(rs, now)
	m.mu.Unlock()
	if saveDue {
		m.performSave(ctx, rs, now)
	}
}

// gcRoom drops a room that has sat idle (not live, not dirty, no close
// already in flight) for at least gcIdleTimeout: the safety net for a
// room that never gets a clean OnLeave, so performClose's own
// grace-period path never runs for it. Any held lock is released first,
// best effort; a failure leaves the room in place to retry on the next
// pass rather than dropping its map entry with a stale lock still held.
func (m *Manager) gcRoom(ctx context.Context, rs *roomState, haveLock bool, lockValue string) {
	if haveLock {
		m.mu.Lock()
		ladder := rs.tokenLadder(m.clock.Now())
		m.mu.Unlock()
		if len(ladder) > 0 {
			if err := m.client.Unlock(ctx, rs.wopiSrc, ladder[0].token, lockValue); err != nil {
				slog.Warn("room: unlock during idle GC failed; will retry", "wopiSrc", rs.wopiSrc, "error", err)
				return
			}
			// A revived room (the stillIdle re-check below finds it live
			// again) must not believe it still holds a lock the host no
			// longer has, or the eager lockDue re-acquire never fires
			// (mirrors performClose's own haveLock reset).
			m.mu.Lock()
			rs.haveLock = false
			m.mu.Unlock()
		} else {
			slog.Warn("room: idle GC found no usable token to unlock; leaving the lock for the host's TTL to expire",
				"wopiSrc", rs.wopiSrc)
		}
	}

	m.mu.Lock()
	// A concurrent Observe/PutDocument/OnJoin could have revived the room
	// between the check that scheduled this GC and this delete; re-verify
	// under the lock rather than dropping a room that came back to life.
	stillIdle := !m.roomLiveLocked(rs, m.clock.Now()) && !rs.dirty && !rs.closing
	fileID := rs.fileID
	if stillIdle {
		m.deleteRoomLocked(rs)
	} else {
		rs.idleSince = time.Time{}
	}
	m.mu.Unlock()
	if stillIdle {
		m.roomDeleted(fileID)
	}
}

// performSave runs one save attempt for rs: it always locks before it
// saves (the unlocked path below runs only as a documented fallback),
// walks the token ladder on a rejection, and records the outcome. It is
// also Shutdown's flush path, called directly and unconditionally on
// every dirty room.
func (m *Manager) performSave(ctx context.Context, rs *roomState, now time.Time) {
	m.mu.Lock()
	if !rs.dirty || rs.conflict {
		m.mu.Unlock()
		return
	}
	if rs.document == nil {
		rs.dirty = false
		m.mu.Unlock()
		return
	}
	document := rs.document
	packer, assets := rs.packer, rs.assets
	// A newer push can replace the document while PutFile runs, so the save keeps its own copy.
	saved := savedDocument{
		seq: rs.documentSeq, epoch: rs.documentEpoch, instance: rs.documentInstance,
		pos: rs.documentPos, full: rs.documentFull,
	}
	lockValue := rs.lockValue
	ladder := rs.tokenLadder(now)
	check := m.saveCheckLocked(rs)
	// firstSaveDone is a one-shot latch, set below when the pass reaches its first
	// PutFile attempt, so the unlocked-PutFile fallback can never re-arm on a later
	// save: lastSaveAttemptAt is not safe for this, since ResolveConflict resets it
	// to bypass the throttle on an overwrite.
	firstEverAttempt := !rs.firstSaveDone
	m.mu.Unlock()

	if len(ladder) == 0 {
		// An empty ladder is not itself proof every token lost write access
		// (a token can also be missing or expired); it must not clear a
		// writeLost flag an earlier pass already set.
		m.recordSaveFailure(rs, now, failures{}, errNoUsableToken)
		return
	}

	if check.needed {
		var ok bool
		if ladder, ok = m.checkAndRefreshLadder(ctx, rs, ladder, now, check); !ok {
			return
		}
	} else {
		slog.Warn("room: the room has no host version to compare; the save runs with no version check", "wopiSrc", rs.wopiSrc)
	}

	if packer != nil {
		// The load and the pack run outside m.mu, and the room never calls into the relay here.
		ctx = wopiclient.WithLongTransfer(ctx)
		packed, ok := m.packOrAbort(ctx, rs, ladder, now, packer, assets, document)
		if !ok {
			return
		}
		document = packed
	}

	saved.hash = sha256.Sum256(document)
	if m.writesSameBytes(rs, check, saved.hash, now) {
		m.recordSaveSuccess(rs, now, check.want, saved)
		return
	}

	m.mu.Lock()
	rs.firstSaveDone = true
	m.mu.Unlock()

	var lastErr error
	var fs failures
	for _, cand := range ladder {
		res := m.attemptSave(ctx, rs, cand, now, document, saved, lockValue, firstEverAttempt)
		switch res.outcome {
		case saveOutcomeDone, saveOutcomeConflictHandled:
			return
		case saveOutcomeTryNext:
			lastErr = res.err
			fs.add(res.err)
		}
	}

	m.recordSaveFailure(rs, now, fs, lastErr)
}

// checkAndRefreshLadder runs the check before the save. It returns false when the save must stop: the
// check found a change or a failure, and it has recorded the outcome.
func (m *Manager) checkAndRefreshLadder(ctx context.Context, rs *roomState, ladder []tokenCandidate, now time.Time, check saveCheck) ([]tokenCandidate, bool) {
	outcome, fs, err := m.checkHostBeforeSave(ctx, rs, ladder, now, check)
	switch outcome {
	case checkChanged:
		return ladder, false
	case checkFailed:
		m.recordSaveFailure(rs, now, fs, err)
		return ladder, false
	}
	// The check can mark a token as unable to write.
	m.mu.Lock()
	defer m.mu.Unlock()
	return rs.tokenLadder(now), true
}

// packOrAbort packs the document with the host assets. It returns false when the save must stop: it has
// then recorded the outcome.
func (m *Manager) packOrAbort(ctx context.Context, rs *roomState, ladder []tokenCandidate, now time.Time, packer Packer, assets *docsfile.Store, document []byte) ([]byte, bool) {
	packed, err := m.packDocs(ctx, rs, ladder, now, packer, assets, document)
	if errors.Is(err, docsfile.ErrStoreNotLoaded) {
		// A reload cleared the store during the save and dropped the document: write nothing.
		slog.Warn("room: the asset store was cleared during the save; the save is skipped", "wopiSrc", rs.wopiSrc)
		return nil, false
	}
	if errors.Is(err, errHostChanged) {
		return nil, false
	}
	if hle, ok := errors.AsType[*hostLoadError](err); ok && docsfile.CodeOf(hle.err) != "" {
		// The host file cannot be read: another program changed it. The users choose.
		slog.Warn("room: the host file cannot be read; entering conflict state", "wopiSrc", rs.wopiSrc, "error", err)
		m.mu.Lock()
		rs.assetsConflict = true
		m.mu.Unlock()
		m.enterConflict(rs, "", false)
		return nil, false
	}
	if err != nil {
		slog.Error("room: cannot prepare the host file; the save fails", "wopiSrc", rs.wopiSrc, "error", err)
		var fs failures
		if hle, ok := errors.AsType[*hostLoadError](err); ok {
			fs.addHostLoad(hle)
		} else {
			fs.add(err)
		}
		m.recordSaveFailure(rs, now, fs, err)
		return nil, false
	}
	return packed, true
}

// saveCheck says how performSave compares the host version before it writes.
type saveCheck struct {
	// needed is false when the save runs with no check: the room has no version to compare.
	needed bool
	want   string
	// fromBase is true when want is the base version of the document epoch.
	fromBase bool
	// pin is true after a "keep" of a conflict with no version: the first successful check takes the host version as want.
	pin bool
}

// saveCheckLocked chooses the version that the host must still have. A "keep" decision comes first:
// the host must still have the version that the user saw. Then the base version of the
// epoch of the document: it is newer than expectedVersion when a new epoch
// loaded the host file after the last save. The caller must hold m.mu.
func (m *Manager) saveCheckLocked(rs *roomState) saveCheck {
	switch {
	case rs.keep.active:
		return saveCheck{needed: true, want: rs.keep.version, pin: !rs.keep.pinned}
	case rs.baseSet && rs.baseEpoch == rs.documentEpoch:
		return saveCheck{needed: true, want: rs.baseVersion, fromBase: true}
	case rs.haveVersion:
		return saveCheck{needed: true, want: rs.expectedVersion}
	}
	return saveCheck{}
}

// maxMissingLogs bounds the warnings of one save about named assets that nothing holds.
const maxMissingLogs = 20

// packDocs fills the asset store from the host file when it is not loaded, then packs the host file.
// A failed load is an error: the room must not write an archive that lacks the images of the host file.
func (m *Manager) packDocs(ctx context.Context, rs *roomState, ladder []tokenCandidate, now time.Time, packer Packer, assets *docsfile.Store, document []byte) ([]byte, error) {
	var ran bool
	var loadedVersion string
	err := assets.EnsureLoaded(func() ([]docsfile.Asset, error) {
		ran = true
		list, version, err := m.loadAssetsDownLadder(ctx, rs, ladder, now, packer)
		loadedVersion = version
		return list, err
	})
	if err != nil {
		return nil, err
	}
	if ran && loadedVersion != "" {
		// The store loaded after a save: a version other than the one that this room wrote is a change by another program.
		// After a "keep" the version that the user saw is the right one.
		m.mu.Lock()
		var changed bool
		if rs.keep.active {
			changed = rs.keep.pinned && rs.keep.version != loadedVersion
		} else {
			changed = rs.haveVersion && rs.expectedVersion != loadedVersion
		}
		m.mu.Unlock()
		if changed {
			slog.Warn("room: the host file changed since the last save, entering conflict state", "wopiSrc", rs.wopiSrc)
			m.enterVersionConflict(ctx, rs, ladder[0].token, loadedVersion)
			return nil, errHostChanged
		}
	}
	archive, missing, err := packer.Pack(document, assets)
	if err != nil {
		return nil, err
	}
	logMissingAssets(rs.wopiSrc, missing)
	return archive, nil
}

// loadAssetsDownLadder loads the assets of the host file with the first token that the host accepts.
func (m *Manager) loadAssetsDownLadder(ctx context.Context, rs *roomState, ladder []tokenCandidate, now time.Time, packer Packer) ([]docsfile.Asset, string, error) {
	var lastErr error
	tried, noWrite := 0, 0
	for _, cand := range ladder {
		tried++
		list, version, err := m.loadHostAssets(ctx, rs.wopiSrc, cand.token, packer)
		if err == nil {
			return list, version, nil
		}
		lastErr = err
		if docsfile.CodeOf(err) != "" {
			break
		}
		res := m.classifyTokenAttempt(rs, now, cand.token, err)
		if res.noWrite {
			noWrite++
		}
		if !res.rejected && !res.noWrite {
			break
		}
	}
	return nil, "", &hostLoadError{err: fmt.Errorf("load the host file for its assets: %w", lastErr), allNoWrite: tried > 0 && noWrite == tried}
}

func logMissingAssets(wopiSrc string, missing []string) {
	for i, id := range missing {
		if i == maxMissingLogs {
			slog.Warn("room: more assets of the document are missing", "wopiSrc", wopiSrc, "count", len(missing)-maxMissingLogs)
			break
		}
		slog.Warn("room: the document names an asset that the room and the host file lack; the save goes on", "wopiSrc", wopiSrc, "asset", id)
	}
}

// hostLoadError is the error of a load of the host file for its assets. allNoWrite is true when
// each token of the ladder got ErrNoWriteAccess.
type hostLoadError struct {
	err        error
	allNoWrite bool
}

func (e *hostLoadError) Error() string { return e.err.Error() }
func (e *hostLoadError) Unwrap() error { return e.err }

// errHostChanged marks a save that stopped because the load showed a version that this room did not write.
var errHostChanged = errors.New("room: the host file changed since the last save")

// loadHostAssets reads the host file with token and returns its assets and its version.
func (m *Manager) loadHostAssets(ctx context.Context, src, token string, packer Packer) ([]docsfile.Asset, string, error) {
	limit := packer.HostLimit()
	rc, version, err := m.client.GetFile(ctx, src, token, limit)
	if err != nil {
		return nil, "", err
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, limit+1))
	if err != nil {
		return nil, "", err
	}
	if int64(len(data)) > limit {
		return nil, "", &docsfile.Error{Code: docsfile.CodeTooLarge, Message: "the host file is larger than the limit"}
	}
	_, list, err := packer.Unpack(data)
	return list, version, err
}

type checkOutcome int

const (
	checkSame checkOutcome = iota
	checkChanged
	checkFailed
)

// checkHostBeforeSave calls CheckFileInfo down the ladder and compares the host version with
// c.want. A difference enters the conflict state and nothing is written. A token that the host
// refuses, or that has no write right, gives way to the next token. Any other failure ends the
// check at once: it is a failed save, not a conflict.
func (m *Manager) checkHostBeforeSave(ctx context.Context, rs *roomState, ladder []tokenCandidate, now time.Time, c saveCheck) (checkOutcome, failures, error) {
	var fs failures
	var lastErr error
	for _, cand := range ladder {
		info, err := m.checkFileInfo(ctx, rs.wopiSrc, cand.token)
		if err != nil {
			fs.add(err)
			lastErr = err
			if res := m.classifyTokenAttempt(rs, now, cand.token, err); !res.rejected && !res.noWrite {
				break
			}
			continue
		}
		if !info.UserCanWrite {
			m.markTokenNoWrite(rs, now, cand.token)
			lastErr = wopiclient.ErrNoWriteAccess{}
			fs.add(lastErr)
			continue
		}
		if c.pin || info.Version == c.want {
			if c.pin {
				m.mu.Lock()
				if rs.keep.active && !rs.keep.pinned {
					rs.keep.version, rs.keep.pinned = info.Version, true
				}
				m.mu.Unlock()
			}
			return checkSame, failures{}, nil
		}
		m.mu.Lock()
		rs.baseDrift = c.fromBase
		m.mu.Unlock()
		m.enterVersionConflict(ctx, rs, cand.token, info.Version)
		slog.Warn("room: the host file changed since the room read or wrote it, entering conflict state",
			"wopiSrc", rs.wopiSrc, "expected", c.want, "got", info.Version)
		return checkChanged, failures{}, nil
	}
	return checkFailed, fs, lastErr
}

// checkFileInfo is CheckFileInfo with the limit of checkTimeout.
func (m *Manager) checkFileInfo(ctx context.Context, src, token string) (wopiclient.FileInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, m.checkTimeout)
	defer cancel()
	return m.client.CheckFileInfo(ctx, src, token)
}

// failures counts the failed calls of one pass by kind. The reason of a stalled save follows from it.
type failures struct {
	tried, noWrite, rejected, tooLarge, other int
}

func (f *failures) add(err error) {
	f.tried++
	switch {
	case errors.As(err, new(wopiclient.ErrNoWriteAccess)):
		f.noWrite++
	case errors.As(err, new(wopiclient.ErrTokenRejected)):
		f.rejected++
	case errors.As(err, new(wopiclient.ErrTooLarge)):
		f.tooLarge++
	default:
		f.other++
	}
}

// addHostLoad counts a failed load of the host file of a room with a Packer. The load tried
// each token, and e.allNoWrite tells that each one got ErrNoWriteAccess.
func (f *failures) addHostLoad(e *hostLoadError) {
	if e.allNoWrite {
		f.add(wopiclient.ErrNoWriteAccess{})
		return
	}
	if errors.As(e.err, new(wopiclient.ErrNoWriteAccess)) {
		f.tried++
		f.other++
		return
	}
	f.add(e.err)
}

// reason gives the Reason* value for the failures. A pass with no failed call had no usable token.
func (f failures) reason() string {
	switch {
	case f.tooLarge > 0:
		return ReasonTooLarge
	case f.other > 0:
		return ReasonHostError
	case f.tried > 0 && f.noWrite == f.tried:
		return ReasonNoWriteAccess
	}
	return ReasonAccessLost
}

// saveAttemptOutcome classifies one performSave ladder candidate: whether
// the save landed, a conflict already ended the whole pass, or the loop
// should carry the error on to the next candidate.
type saveAttemptOutcome int

const (
	saveOutcomeDone saveAttemptOutcome = iota
	saveOutcomeConflictHandled
	saveOutcomeTryNext
)

// saveAttempt is attemptSave's result for one ladder candidate. err and
// noWrite are meaningful only for saveOutcomeTryNext: err is the failure
// to carry as performSave's lastErr, and noWrite reports whether it was
// ErrNoWriteAccess, for performSave's allNoWrite tracking.
type saveAttempt struct {
	outcome saveAttemptOutcome
	err     error
	noWrite bool
}

// attemptSave runs one performSave ladder candidate: ensureLocked, then
// PutFile. It classifies both calls' failures so performSave's loop can
// stay a plain dispatch over the three outcomes.
func (m *Manager) attemptSave(ctx context.Context, rs *roomState, cand tokenCandidate, now time.Time, document []byte, saved savedDocument, lockValue string, firstEverAttempt bool) saveAttempt {
	if err := m.ensureLocked(ctx, rs, cand.token, now); err != nil {
		res := m.classifyTokenAttempt(rs, now, cand.token, err)
		switch {
		case res.rejected:
			return saveAttempt{outcome: saveOutcomeTryNext, err: err}
		case res.noWrite:
			// A 401 means the token is valid but the write bit is off;
			// treat it like a rejection, not the generic transient-fault
			// path below.
			return saveAttempt{outcome: saveOutcomeTryNext, err: err, noWrite: true}
		case res.conflict != nil:
			// ensureLocked already flipped rs.conflict for a foreign
			// lock; no other token changes that outcome.
			return saveAttempt{outcome: saveOutcomeConflictHandled}
		}

		// Some other failure (network, host fault). An unlocked
		// PutFile succeeds only while the host still holds no lock and
		// the file is still empty. Try it as a last resort on the
		// room's very first ever save, so a host quirk in Lock itself
		// cannot block the first write to a brand new file that a
		// plain, unlocked PutFile would have accepted.
		if firstEverAttempt {
			if version, putErr := m.client.PutFile(ctx, rs.wopiSrc, cand.token, "", document); putErr == nil {
				m.recordSaveSuccess(rs, now, version, saved)
				return saveAttempt{outcome: saveOutcomeDone}
			}
		}
		return saveAttempt{outcome: saveOutcomeTryNext, err: err}
	}

	version, err := m.client.PutFile(ctx, rs.wopiSrc, cand.token, lockValue, document)
	if err == nil {
		m.recordSaveSuccess(rs, now, version, saved)
		return saveAttempt{outcome: saveOutcomeDone}
	}

	res := m.classifyTokenAttempt(rs, now, cand.token, err)
	switch {
	case res.rejected:
		return saveAttempt{outcome: saveOutcomeTryNext, err: err}
	case res.noWrite:
		return saveAttempt{outcome: saveOutcomeTryNext, err: err, noWrite: true}
	case res.conflict != nil:
		if res.conflict.CurrentLock != "" && res.conflict.CurrentLock != lockValue {
			m.enterConflict(rs, res.conflict.CurrentLock, true)
			return saveAttempt{outcome: saveOutcomeConflictHandled}
		}
		// An empty or matching lock on a PutFile 409 straight after a
		// successful Lock is unexpected; treat it as transient and
		// let the next pass re-lock and retry.
		m.mu.Lock()
		rs.haveLock = false
		m.mu.Unlock()
		return saveAttempt{outcome: saveOutcomeTryNext, err: err}
	default:
		return saveAttempt{outcome: saveOutcomeTryNext, err: err}
	}
}

// ensureLocked runs the LOCK state machine: a success or a 409 that
// already carries our own value both count as holding the lock; an
// empty-lock 409 (the expired/absent edge) gets one LOCK retry; any
// foreign value enters conflict state.
//
// When ResolveConflict(overwrite) left a forceUnlockValue on record, this
// tries UnlockAndRelock against it first: a plain LOCK never succeeds
// while the host still holds someone else's value, so an overwrite could
// otherwise never actually land while the foreign lock persists.
// forceUnlockValue is consumed here as a one-shot, regardless of the
// outcome.
func (m *Manager) ensureLocked(ctx context.Context, rs *roomState, token string, now time.Time) error {
	m.mu.Lock()
	lockValue := rs.lockValue
	forceUnlock := rs.forceUnlockValue
	rs.forceUnlockValue = ""
	m.mu.Unlock()

	if forceUnlock != "" {
		err := m.client.UnlockAndRelock(ctx, rs.wopiSrc, token, lockValue, forceUnlock)
		if err == nil {
			m.markLocked(rs, now)
			return nil
		}
		if conflict, ok := errors.AsType[wopiclient.ErrLockConflict](err); ok {
			if conflict.CurrentLock != "" && conflict.CurrentLock != lockValue {
				m.enterConflict(rs, conflict.CurrentLock, true)
				return err
			}
			// An empty CurrentLock (the old lock had already expired) or a
			// 409 that already carries our own value: fall through to a
			// plain LOCK below, which succeeds either way (a same-value
			// refresh, or a fresh acquire once nothing else holds the
			// file).
		} else {
			// Not a lock conflict at all: this candidate's own token is the
			// problem (rejected, no write access, or a generic host
			// fault), not the foreign lock UnlockAndRelock was aimed at.
			// Restore the one-shot Overwrite intent so performSave's next
			// ladder candidate still gets to retry UnlockAndRelock against
			// it, instead of falling through to a plain LOCK that would
			// 409 on the still-live foreign lock and re-enter conflict
			// (a token-only failure must not spend the user's Overwrite
			// decision).
			m.mu.Lock()
			rs.forceUnlockValue = forceUnlock
			m.mu.Unlock()
			return err
		}
	}

	err := m.client.Lock(ctx, rs.wopiSrc, token, lockValue)
	if err == nil {
		m.markLocked(rs, now)
		return nil
	}

	conflict, ok := errors.AsType[wopiclient.ErrLockConflict](err)
	if !ok {
		return err
	}

	if conflict.CurrentLock == "" {
		err2 := m.client.Lock(ctx, rs.wopiSrc, token, lockValue)
		if err2 == nil {
			m.markLocked(rs, now)
			return nil
		}
		// A foreign lock discovered on this retry (own-value or genuinely
		// foreign) must resolve exactly like the first attempt's own
		// default case below: a bare `return err2` here would leave the
		// room retrying LOCK+PUT against the host every poll interval
		// with rs.conflict never set, and no conflict-state event ever
		// reaching clients.
		if conflict2, ok := errors.AsType[wopiclient.ErrLockConflict](err2); ok && conflict2.CurrentLock != "" {
			return m.resolveForeignLock(ctx, rs, token, lockValue, conflict2, err2, now)
		}
		return err2
	}

	return m.resolveForeignLock(ctx, rs, token, lockValue, conflict, err, now)
}

// resolveForeignLock handles a LOCK 409 whose CurrentLock is not the
// empty-lock retry edge. This room's own value counts as already holding
// it (WOPI defines a same-value LOCK as a refresh). Any other value enters
// conflict state. origErr is returned unchanged when the value does not
// resolve the lock.
func (m *Manager) resolveForeignLock(ctx context.Context, rs *roomState, token, lockValue string, conflict wopiclient.ErrLockConflict, origErr error, now time.Time) error {
	if conflict.CurrentLock == lockValue {
		m.markLocked(rs, now)
		return nil
	}
	// A "keep" takes over only the foreign lock that the user saw.
	m.mu.Lock()
	keep := rs.keep.active && rs.keep.lock != "" && rs.keep.lock == conflict.CurrentLock
	m.mu.Unlock()
	if keep && m.client.UnlockAndRelock(ctx, rs.wopiSrc, token, lockValue, conflict.CurrentLock) == nil {
		m.markLocked(rs, now)
		return nil
	}
	m.enterConflict(rs, conflict.CurrentLock, true)
	return origErr
}

func (m *Manager) markLocked(rs *roomState, now time.Time) {
	m.mu.Lock()
	rs.haveLock = true
	rs.lastLockAt = now
	rs.lockBackoff = 0
	rs.nextLockAttemptAt = time.Time{}
	m.mu.Unlock()
}

// refreshLock tries REFRESH_LOCK down the token ladder; an empty-lock 409
// means the lock already expired (cache.touch cannot revive it), so that
// candidate falls through to a full re-LOCK instead; a foreign value
// enters conflict state. Like performSave, it tracks whether every
// candidate failure in the pass is ErrNoWriteAccess, so a live room that
// loses write access on refresh reports saveStalled at once, on the pass
// that next finds it dirty, rather than after saveStalledWindow.
func (m *Manager) refreshLock(ctx context.Context, rs *roomState, now time.Time) {
	m.mu.Lock()
	ladder := rs.tokenLadder(now)
	lockValue := rs.lockValue
	m.mu.Unlock()
	if len(ladder) == 0 {
		m.recordLockFailure(rs, now, false)
		return
	}

	allNoWrite := true
	for _, cand := range ladder {
		err := m.client.RefreshLock(ctx, rs.wopiSrc, cand.token, lockValue)
		if err == nil {
			m.markLocked(rs, now)
			return
		}

		res := m.classifyTokenAttempt(rs, now, cand.token, err)
		switch {
		case res.conflict != nil:
			switch res.conflict.CurrentLock {
			case "":
				if lockErr := m.ensureLocked(ctx, rs, cand.token, now); lockErr == nil {
					return
				}
				allNoWrite = false
				continue
			case lockValue:
				m.markLocked(rs, now)
				return
			default:
				m.enterConflict(rs, res.conflict.CurrentLock, true)
				return
			}
		case res.rejected:
			allNoWrite = false
			continue
		case res.noWrite:
			continue
		default:
			allNoWrite = false
			slog.Warn("room: refresh lock failed", "wopiSrc", rs.wopiSrc, "error", err)
		}
	}

	m.recordLockFailure(rs, now, allNoWrite)
}

// recordLockFailure records a failed lock refresh or a failed eager lock. The next try waits as
// long as the retry of a failed save. allNoWrite is true when each token got ErrNoWriteAccess.
func (m *Manager) recordLockFailure(rs *roomState, now time.Time, allNoWrite bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rs.lockBackoff = nextBackoff(rs.lockBackoff)
	rs.nextLockAttemptAt = now.Add(rs.lockBackoff)
	if allNoWrite {
		rs.writeLost = true
		rs.failReason = ReasonNoWriteAccess
	}
}

// nextBackoff doubles the retry delay, from initialBackoff up to maxBackoff.
func nextBackoff(current time.Duration) time.Duration {
	if current == 0 {
		return initialBackoff
	}
	return min(current*2, maxBackoff)
}

// checkVersion compares the host's live Version against the last one this
// Manager posted, and enters conflict state on a mismatch. It is a no-op
// until the room has posted at least one save (haveVersion), since there
// is nothing yet to compare against.
func (m *Manager) checkVersion(ctx context.Context, rs *roomState, now time.Time) {
	m.mu.Lock()
	token := rs.anyLiveToken(now)
	expected := rs.expectedVersion
	haveVersion := rs.haveVersion
	m.mu.Unlock()

	if token == "" || !haveVersion {
		return
	}

	info, err := m.client.CheckFileInfo(ctx, rs.wopiSrc, token)
	if err != nil {
		slog.Warn("room: version check failed", "wopiSrc", rs.wopiSrc, "error", err)
		return
	}
	if info.Version != expected {
		m.enterVersionConflict(ctx, rs, token, info.Version)
		slog.Warn("room: version drift detected, entering conflict state",
			"wopiSrc", rs.wopiSrc, "expected", expected, "got", info.Version)
	}
}

// performClose runs the final flush and unlock. The last disconnect is
// exempt from the ServerSaveInterval/idle-flush throttle, so this save
// runs as soon as the close grace elapses, gated only by a still-pending
// backoff wait (closeSaveDueLocked). A dirty room that still fails to
// save (every tracked token rejected) stays open, still closing, and
// retries on a later pass: a save keeps retrying even after the last
// client leaves, so this never discards the retained document.
func (m *Manager) performClose(ctx context.Context, rs *roomState, now time.Time) {
	m.mu.Lock()
	if rs.handedOff || !rs.closing || now.Before(rs.closeAt) {
		m.mu.Unlock()
		return
	}
	dirty := rs.dirty
	conflict := rs.conflict
	due := closeSaveDueLocked(rs, now)
	m.mu.Unlock()

	if dirty && !conflict {
		if !due {
			return
		}
		m.performSave(ctx, rs, now)
	}

	m.mu.Lock()
	stillClosing := rs.closing && !now.Before(rs.closeAt)
	stillDirty := rs.dirty
	haveLock := rs.haveLock
	lockValue := rs.lockValue
	handedOff := rs.handedOff
	m.mu.Unlock()

	if !stillClosing || handedOff {
		return // a rejoin landed mid-save and canceled the close, or the room moved
	}
	if stillDirty {
		return // the save failed; keep the room open and retry later
	}

	if haveLock {
		m.unlockOnClose(ctx, rs, now, lockValue)
	}

	m.mu.Lock()
	// A user can rejoin, or a document can arrive, while Unlock runs: the room must live on.
	if !rs.closing || rs.liveUserCount > 0 || rs.dirty {
		m.mu.Unlock()
		return
	}
	fileID := rs.fileID
	m.deleteRoomLocked(rs)
	m.mu.Unlock()
	m.roomDeleted(fileID)
}

func (m *Manager) unlockOnClose(ctx context.Context, rs *roomState, now time.Time, lockValue string) {
	m.mu.Lock()
	ladder := rs.tokenLadder(now)
	m.mu.Unlock()
	if len(ladder) == 0 {
		slog.Warn("room: no usable token to unlock on close; leaving the lock for the host's TTL to expire",
			"wopiSrc", rs.wopiSrc)
		return
	}
	if err := m.client.Unlock(ctx, rs.wopiSrc, ladder[0].token, lockValue); err != nil {
		slog.Warn("room: unlock on close failed", "wopiSrc", rs.wopiSrc, "error", err)
		return
	}
	m.mu.Lock()
	rs.haveLock = false
	m.mu.Unlock()
}

func (m *Manager) roomDeleted(fileID string) {
	if fileID != "" && m.onRoomDeleted != nil {
		m.onRoomDeleted(fileID)
	}
}

// deleteRoomLocked drops rs from every m.rooms key it is aliased under
// (several WOPISrc spellings can share one room), and from m.byFileID,
// guarded by cur == rs so this can never delete a different room's
// fileID index entry out from under it. The caller must hold m.mu.
func (m *Manager) deleteRoomLocked(rs *roomState) {
	for src := range rs.wopiSrcs {
		delete(m.rooms, src)
	}
	if rs.fileID != "" {
		if cur, ok := m.byFileID[rs.fileID]; ok && cur == rs {
			delete(m.byFileID, rs.fileID)
		}
	}
}

// checkTokenExpiry warns, once per token, when a tracked token drops
// under tokenExpiryWarnWindow of its own expiry.
func (m *Manager) checkTokenExpiry(rs *roomState, now time.Time) {
	// due copies expiresAt out under the lock, instead of carrying the
	// *tokenInfo pointer past m.mu.Unlock(): every field of
	// roomState/tokenInfo is guarded by m.mu, and reading info.expiresAt
	// after the unlock below would be an unguarded read racing a
	// concurrent Observe.
	type due struct {
		userID    string
		expiresAt time.Time
	}

	m.mu.Lock()
	var toWarn []due
	for userID, info := range rs.tokens {
		if info.warned || !now.Before(info.expiresAt) {
			continue
		}
		if info.expiresAt.Sub(now) <= tokenExpiryWarnWindow {
			info.warned = true
			toWarn = append(toWarn, due{userID, info.expiresAt})
		}
	}
	fileID := rs.fileID
	hook := m.onTokenExpiring
	m.mu.Unlock()

	for _, w := range toWarn {
		slog.Warn("room: access token nearing expiry", "fileID", fileID, "userID", w.userID, "expiresAt", w.expiresAt)
		if hook != nil {
			hook(fileID, w.userID)
		}
	}
}

// tokenAttemptResult classifies one ladder candidate's WOPI-call error, for
// classifyTokenAttempt below. rejected and noWrite are mutually exclusive
// with conflict != nil; none set means err was some other failure
// (network, host fault) for the caller's own generic-failure path.
type tokenAttemptResult struct {
	rejected bool
	noWrite  bool
	conflict *wopiclient.ErrLockConflict
}

// classifyTokenAttempt classifies one ladder candidate's failed WOPI call
// (Lock, RefreshLock, or PutFile). It centralizes error classification
// that performSave's two branches and refreshLock would otherwise each
// duplicate: ErrTokenRejected and ErrNoWriteAccess both get recorded
// against token right here, so the next tokenLadder build skips it; an
// ErrLockConflict is only reported back, not acted on, since its cascade
// differs enough across the three call sites (ensureLocked already
// handles its own conflict, PutFile's 409 has its own empty/foreign
// split, REFRESH_LOCK's empty case retries a full re-LOCK) to stay
// outside this helper.
func (m *Manager) classifyTokenAttempt(rs *roomState, now time.Time, token string, err error) tokenAttemptResult {
	if _, ok := errors.AsType[wopiclient.ErrTokenRejected](err); ok {
		m.markTokenFailed(rs, now, token)
		return tokenAttemptResult{rejected: true}
	}
	if _, ok := errors.AsType[wopiclient.ErrNoWriteAccess](err); ok {
		m.markTokenNoWrite(rs, now, token)
		return tokenAttemptResult{noWrite: true}
	}
	if conflict, ok := errors.AsType[wopiclient.ErrLockConflict](err); ok {
		return tokenAttemptResult{conflict: &conflict}
	}
	return tokenAttemptResult{}
}

// markTokenFailed records that token was rejected outright (403), so the
// save ladder skips it for failedTokenTTL.
func (m *Manager) markTokenFailed(rs *roomState, now time.Time, token string) {
	m.mu.Lock()
	rs.failedTokens[token] = now
	m.mu.Unlock()
}

// markTokenNoWrite records that token got a 401 (ErrNoWriteAccess): the
// token is valid but the user's write ability is off. Like markTokenFailed, it
// skips the token on the save ladder for failedTokenTTL. The mark then ends,
// so that a file that comes back from the trash saves again with no new request of the user.
func (m *Manager) markTokenNoWrite(rs *roomState, now time.Time, token string) {
	m.markTokenFailed(rs, now, token)
}

// savedDocument holds what performSave copied with the document at its start.
type savedDocument struct {
	seq      uint64
	epoch    string
	instance string
	pos      uint64
	full     bool
	hash     [sha256.Size]byte
}

// recordSaveSuccess records a completed PutFile. saved.seq is the rs.documentSeq
// performSave captured when it snapshotted the document it just sent: dirty
// clears only when no newer PutDocument landed while that network call was
// in flight; otherwise the room stays dirty so the newer document is not
// silently dropped as already saved. A save of a full push tells the host version through onHostSaved.
func (m *Manager) recordSaveSuccess(rs *roomState, now time.Time, version string, saved savedDocument) {
	m.mu.Lock()
	if rs.documentSeq == saved.seq {
		rs.dirty = false
	}
	rs.lastSaveAttemptAt = now
	rs.expectedVersion = version
	rs.haveVersion = true
	rs.baseSet = false
	rs.backoff = 0
	rs.nextRetryAt = time.Time{}
	rs.firstFailedSaveAt = time.Time{}
	rs.writeLost = false
	rs.failReason = ""
	rs.keep = keepDecision{}
	fileID := rs.fileID
	m.noteLastSaveLocked(lastSave{
		fileID: fileID, version: version, epoch: saved.epoch, instance: saved.instance, pos: saved.pos, full: saved.full, hash: saved.hash, at: now,
	})
	m.mu.Unlock()
	if saved.full && m.onHostSaved != nil && fileID != "" {
		m.onHostSaved(fileID, SavedVersion{Version: version, Epoch: saved.epoch, Instance: saved.instance, Pos: saved.pos})
	}
}

// recordSaveFailure records one failed save pass. fs holds the failed calls of the pass and err
// the last error, for the log. When every call got ErrNoWriteAccess, it sets rs.writeLost. A pass
// that tried no token keeps the reason of an earlier pass that found write access lost, so that an
// empty ladder cannot mask it.
func (m *Manager) recordSaveFailure(rs *roomState, now time.Time, fs failures, err error) {
	m.mu.Lock()
	rs.lastSaveAttemptAt = now
	rs.backoff = nextBackoff(rs.backoff)
	rs.nextRetryAt = now.Add(rs.backoff)
	if rs.firstFailedSaveAt.IsZero() {
		rs.firstFailedSaveAt = now
	}
	reason := fs.reason()
	switch {
	case fs.tried == 0 && rs.writeLost:
		reason = rs.failReason
	case reason == ReasonNoWriteAccess:
		rs.writeLost = true
	}
	rs.failReason = reason
	m.mu.Unlock()
	slog.Warn("room: save failed for every tracked token", "wopiSrc", rs.wopiSrc, "reason", reason, "error", err)
}

// enterVersionConflict enters the conflict state for a host version that this room did not write.
// It records the version, and the lock that a foreign program holds now, so that a "keep" covers
// only what the user sees. A failed read of the lock is not fatal: the conflict then has no lock.
func (m *Manager) enterVersionConflict(ctx context.Context, rs *roomState, token, version string) {
	lock := m.readForeignLock(ctx, rs, token)
	m.enterConflictSeen(rs, lock, lock != "", version, true)
}

// readForeignLock returns the lock of the host file when another value than the lock of this room holds it.
func (m *Manager) readForeignLock(ctx context.Context, rs *roomState, token string) string {
	m.mu.Lock()
	own := rs.lockValue
	m.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, m.checkTimeout)
	defer cancel()
	lock, err := m.client.GetLock(ctx, rs.wopiSrc, token)
	if err != nil {
		slog.Warn("room: cannot read the lock of the host file", "wopiSrc", rs.wopiSrc, "error", err)
		return ""
	}
	if lock == own {
		return ""
	}
	return lock
}
