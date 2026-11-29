package room

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

// errFakeLockFailure is a generic, non-token, non-conflict Lock failure a
// test can script: it stands in for a transport error or an
// unrecognized host fault, distinct from the two errors Client's callers
// specifically branch on.
var errFakeLockFailure = errors.New("fakeClient: simulated lock failure")

// Names of the operations of fakeClient.failNext.
const (
	opCheck   = "check"
	opGet     = "get"
	opPut     = "put"
	opLock    = "lock"
	opRefresh = "refresh"
	opUnlock  = "unlock"
	opRelock  = "relock"
	opGetLock = "getlock"
)

// Errors that stand for the host statuses 404, 413, 500, and 503 of the real client.
var (
	errHost404 error = wopiclient.ErrNotFound{}
	errHost413 error = wopiclient.ErrTooLarge{}
	errHost500 error = wopiclient.ErrProofRejected{}
	errHost503 error = wopiclient.HTTPError{Op: "fake", Status: 503}
)

// fakeClient is a Client whose per-token behavior a test scripts up
// front, so the save-throttle and token-ladder tests can force an exact
// error sequence (a 403 on one token, success on another) without a real
// or fake WOPI host. It records every call for assertions.
type fakeClient struct {
	mu sync.Mutex

	// rejectTokens names tokens every call rejects with ErrTokenRejected.
	rejectTokens map[string]bool
	// noWriteTokens names tokens every call rejects with
	// ErrNoWriteAccess: a token that is valid but carries no write
	// ability.
	noWriteTokens map[string]bool
	// noWritePutTokens names tokens whose Lock call succeeds but whose
	// PutFile call rejects with ErrNoWriteAccess: write ability drops
	// between LOCK and PutFile, so a test can pin the writeLost tracking
	// through performSave's PutFile branch, not just its ensureLocked
	// branch.
	noWritePutTokens map[string]bool
	// genericFailTokens names tokens whose PutFile call fails with
	// errFakeLockFailure: a non-token, non-write-access failure kind, so
	// a test can force performSave's writeLost tracking to see a mixed
	// pass (one token 401s, another hits a different failure).
	genericFailTokens map[string]bool
	// failLockGeneric makes every Lock call fail with errFakeLockFailure,
	// regardless of token, so a test can force performSave's
	// unlocked-PutFile fallback without a token rejection or a lock
	// conflict.
	failLockGeneric bool
	// lockConflictQueue lets a test script an exact sequence of
	// ErrLockConflict responses for one token's successive Lock calls: the
	// real wopitest.Host can never 409 a LOCK with an empty CurrentLock (an
	// empty current lock always just succeeds there), so this is the only
	// way to simulate ensureLocked's empty-lock retry itself landing on a
	// foreign lock (bug: the retry path must enter conflict too).
	lockConflictQueue map[string][]wopiclient.ErrLockConflict
	// refreshConflictQueue and putConflictQueue script the successive RefreshLock and
	// PutFile calls of one token like lockConflictQueue does for Lock: each entry is a
	// lock conflict with a foreign, an empty, or the own lock id.
	refreshConflictQueue map[string][]wopiclient.ErrLockConflict
	putConflictQueue     map[string][]wopiclient.ErrLockConflict
	// opErrors holds, per operation name (opCheck, opGet, opPut, opLock, opRefresh, opUnlock), the errors that
	// the next calls of the operation return, one for each call, whatever the token.
	opErrors map[string][]error
	// cannotWriteInfo names tokens whose CheckFileInfo answers UserCanWrite false.
	cannotWriteInfo map[string]bool
	// hostLock is the lock that GetLock answers. It is empty when the file has no lock.
	hostLock string
	// afterLock, when set, runs after each successful Lock call, outside c.mu, with the token of the call.
	afterLock func(token string)
	// blockCheck makes CheckFileInfo wait for the end of its context, like a host that does not answer.
	blockCheck bool
	// nextVersion is the X-WOPI-ItemVersion PutFile returns; it
	// increments on every successful PutFile, mimicking Drive's ETag.
	nextVersion int

	// putDelay, when set, has PutFile sleep before it records the call,
	// widening the window a race test needs to observe two PutFile calls
	// overlapping if the per-room inFlight guard ever failed to
	// serialize them.
	putDelay time.Duration
	// inFlightPuts and maxInFlightPuts track how many PutFile calls are
	// concurrently in progress, for that same race test; both are
	// updated with atomic ops so -race and concurrent callers agree.
	inFlightPuts    int32
	maxInFlightPuts int32

	// hostFile is the body that GetFile returns, and getErr is its error when set.
	hostFile []byte
	getErr   error
	getCalls int
	// getNoWrite makes GetFile answer ErrNoWriteAccess.
	getNoWrite bool

	lockCalls    []call
	refreshCalls []call
	unlockCalls  []call
	relockCalls  []relockCall
	putCalls     []putCall
	checkCalls   []call
}

type call struct {
	token string
	lock  string
}

type relockCall struct {
	token            string
	newLock, oldLock string
}

type putCall struct {
	token string
	lock  string
	body  []byte
}

func newFakeClient() *fakeClient {
	return &fakeClient{
		rejectTokens:      map[string]bool{},
		noWriteTokens:     map[string]bool{},
		noWritePutTokens:  map[string]bool{},
		genericFailTokens: map[string]bool{},
		cannotWriteInfo:   map[string]bool{},
	}
}

func (c *fakeClient) reject(token string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.rejectTokens[token] = true
}

// failNext makes the next n calls of operation op return err.
func (c *fakeClient) failNext(op string, n int, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.opErrors == nil {
		c.opErrors = map[string][]error{}
	}
	for range n {
		c.opErrors[op] = append(c.opErrors[op], err)
	}
}

// nextOpErrLocked pops the scripted error of op. The caller must hold c.mu.
func (c *fakeClient) nextOpErrLocked(op string) error {
	queue := c.opErrors[op]
	if len(queue) == 0 {
		return nil
	}
	c.opErrors[op] = queue[1:]
	return queue[0]
}

func (c *fakeClient) queueRefreshConflicts(token string, conflicts ...wopiclient.ErrLockConflict) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.refreshConflictQueue == nil {
		c.refreshConflictQueue = map[string][]wopiclient.ErrLockConflict{}
	}
	c.refreshConflictQueue[token] = append(c.refreshConflictQueue[token], conflicts...)
}

func (c *fakeClient) queuePutConflicts(token string, conflicts ...wopiclient.ErrLockConflict) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.putConflictQueue == nil {
		c.putConflictQueue = map[string][]wopiclient.ErrLockConflict{}
	}
	c.putConflictQueue[token] = append(c.putConflictQueue[token], conflicts...)
}

func (c *fakeClient) CheckFileInfo(ctx context.Context, _, token string) (wopiclient.FileInfo, error) {
	c.mu.Lock()
	c.checkCalls = append(c.checkCalls, call{token: token})
	block := c.blockCheck
	c.mu.Unlock()
	if block {
		<-ctx.Done()
		return wopiclient.FileInfo{}, ctx.Err()
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.nextOpErrLocked(opCheck); err != nil {
		return wopiclient.FileInfo{}, err
	}
	if c.rejectTokens[token] {
		return wopiclient.FileInfo{}, wopiclient.ErrTokenRejected{}
	}
	canWrite := !c.noWriteTokens[token] && !c.cannotWriteInfo[token]
	return wopiclient.FileInfo{Version: c.versionLocked(), UserCanWrite: canWrite}, nil
}

func (c *fakeClient) GetFile(_ context.Context, _, token string, _ ...int64) (io.ReadCloser, string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.getCalls++
	if err := c.nextOpErrLocked(opGet); err != nil {
		return nil, "", err
	}
	if c.rejectTokens[token] {
		return nil, "", wopiclient.ErrTokenRejected{}
	}
	if c.getNoWrite {
		return nil, "", wopiclient.ErrNoWriteAccess{}
	}
	if c.getErr != nil {
		return nil, "", c.getErr
	}
	return io.NopCloser(bytes.NewReader(c.hostFile)), c.versionLocked(), nil
}

func (c *fakeClient) PutFile(_ context.Context, _, token, lock string, body []byte) (string, error) {
	n := atomic.AddInt32(&c.inFlightPuts, 1)
	for {
		cur := atomic.LoadInt32(&c.maxInFlightPuts)
		if n <= cur || atomic.CompareAndSwapInt32(&c.maxInFlightPuts, cur, n) {
			break
		}
	}
	if c.putDelay > 0 {
		time.Sleep(c.putDelay)
	}
	defer atomic.AddInt32(&c.inFlightPuts, -1)

	c.mu.Lock()
	defer c.mu.Unlock()
	c.putCalls = append(c.putCalls, putCall{token: token, lock: lock, body: append([]byte(nil), body...)})
	if err := c.nextOpErrLocked(opPut); err != nil {
		return "", err
	}
	if queue := c.putConflictQueue[token]; len(queue) > 0 {
		c.putConflictQueue[token] = queue[1:]
		return "", queue[0]
	}
	if c.rejectTokens[token] {
		return "", wopiclient.ErrTokenRejected{}
	}
	if c.noWriteTokens[token] || c.noWritePutTokens[token] {
		return "", wopiclient.ErrNoWriteAccess{}
	}
	if c.genericFailTokens[token] {
		return "", errFakeLockFailure
	}
	c.nextVersion++
	return c.versionLocked(), nil
}

func (c *fakeClient) Lock(_ context.Context, _, token, lock string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lockCalls = append(c.lockCalls, call{token: token, lock: lock})
	if err := c.nextOpErrLocked(opLock); err != nil {
		return err
	}
	if c.afterLock != nil && !c.rejectTokens[token] && !c.noWriteTokens[token] && !c.failLockGeneric && len(c.lockConflictQueue[token]) == 0 {
		hook := c.afterLock
		c.mu.Unlock()
		hook(token)
		c.mu.Lock()
		return nil
	}
	if c.rejectTokens[token] {
		return wopiclient.ErrTokenRejected{}
	}
	if c.noWriteTokens[token] {
		return wopiclient.ErrNoWriteAccess{}
	}
	if c.failLockGeneric {
		return errFakeLockFailure
	}
	if queue := c.lockConflictQueue[token]; len(queue) > 0 {
		conflict := queue[0]
		c.lockConflictQueue[token] = queue[1:]
		return conflict
	}
	return nil
}

// queueLockConflicts scripts token's next len(conflicts) Lock calls to
// return each conflict in order, before falling back to success.
func (c *fakeClient) queueLockConflicts(token string, conflicts ...wopiclient.ErrLockConflict) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.lockConflictQueue == nil {
		c.lockConflictQueue = map[string][]wopiclient.ErrLockConflict{}
	}
	c.lockConflictQueue[token] = append(c.lockConflictQueue[token], conflicts...)
}

func (c *fakeClient) GetLock(_ context.Context, _, token string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.nextOpErrLocked(opGetLock); err != nil {
		return "", err
	}
	if c.rejectTokens[token] {
		return "", wopiclient.ErrTokenRejected{}
	}
	return c.hostLock, nil
}

func (c *fakeClient) RefreshLock(_ context.Context, _, token, lock string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.refreshCalls = append(c.refreshCalls, call{token: token, lock: lock})
	if err := c.nextOpErrLocked(opRefresh); err != nil {
		return err
	}
	if queue := c.refreshConflictQueue[token]; len(queue) > 0 {
		c.refreshConflictQueue[token] = queue[1:]
		return queue[0]
	}
	if c.rejectTokens[token] {
		return wopiclient.ErrTokenRejected{}
	}
	if c.noWriteTokens[token] {
		return wopiclient.ErrNoWriteAccess{}
	}
	return nil
}

func (c *fakeClient) Unlock(_ context.Context, _, token, lock string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.unlockCalls = append(c.unlockCalls, call{token: token, lock: lock})
	if err := c.nextOpErrLocked(opUnlock); err != nil {
		return err
	}
	if c.rejectTokens[token] {
		return wopiclient.ErrTokenRejected{}
	}
	return nil
}

func (c *fakeClient) UnlockAndRelock(_ context.Context, _, token, newLock, oldLock string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.relockCalls = append(c.relockCalls, relockCall{token: token, newLock: newLock, oldLock: oldLock})
	if err := c.nextOpErrLocked(opRelock); err != nil {
		return err
	}
	if c.rejectTokens[token] {
		return wopiclient.ErrTokenRejected{}
	}
	return nil
}

// versionLocked stringifies nextVersion; the caller must hold c.mu.
func (c *fakeClient) versionLocked() string {
	return strconv.Itoa(c.nextVersion)
}

func (c *fakeClient) putCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.putCalls)
}

func (c *fakeClient) lockCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.lockCalls)
}

func (c *fakeClient) unlockCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.unlockCalls)
}

func (c *fakeClient) lastPut() putCall {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.putCalls[len(c.putCalls)-1]
}

// hostChanges simulates another application that changes the file on the host.
func (c *fakeClient) hostChanges() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.nextVersion++
	return c.versionLocked()
}

func (c *fakeClient) checkCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.checkCalls)
}

func (c *fakeClient) refreshCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.refreshCalls)
}
