package wopitest

import (
	"net/http"
	"time"
)

// Op names one WOPI operation of the host, for a fault or a delay.
type Op string

// The operations that a test can disturb.
const (
	OpCheckFileInfo Op = "CheckFileInfo"
	OpGetFile       Op = "GetFile"
	OpPutFile       Op = "PutFile"
	OpLock          Op = "Lock"
	OpRefreshLock   Op = "RefreshLock"
	OpUnlock        Op = "Unlock"
)

// lockOps maps the X-WOPI-Override value of a lock call to its operation. LOCK covers UnlockAndRelock too.
var lockOps = map[string]Op{"LOCK": OpLock, "REFRESH_LOCK": OpRefreshLock, "UNLOCK": OpUnlock}

type fault struct {
	remaining int
	status    int
}

// FailNext makes the next n calls of op answer status (for example 401, 403, 404, 413, 500, 503)
// before the host looks at the token or at the state. A call that fails changes nothing on the host.
// A later call replaces the plan of op. FailNext with n 0 clears it.
func (h *Host) FailNext(op Op, n, status int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if n <= 0 {
		delete(h.faults, op)
		return
	}
	h.faults[op] = &fault{remaining: n, status: status}
}

// Delay makes each call of op wait d before the host handles it. Delay with 0 clears it.
func (h *Host) Delay(op Op, d time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if d <= 0 {
		delete(h.delays, op)
		return
	}
	h.delays[op] = d
}

// injectFault applies the delay and the fault of op. It reports true when it answered the call.
func (h *Host) injectFault(w http.ResponseWriter, op Op) bool {
	h.mu.Lock()
	delay := h.delays[op]
	status := 0
	if f, ok := h.faults[op]; ok {
		status = f.status
		f.remaining--
		if f.remaining <= 0 {
			delete(h.faults, op)
		}
	}
	h.mu.Unlock()

	if delay > 0 {
		time.Sleep(delay)
	}
	if status == 0 {
		return false
	}
	http.Error(w, "wopitest: injected status", status)
	return true
}

// SetForeignLock gives the item the lock value lock, as another editor that holds it. The lock lives for the
// lock TTL of the host. It reports false when the item does not exist.
func (h *Host) SetForeignLock(id, lock string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	f, ok := h.files[id]
	if !ok {
		return false
	}
	f.lock = lock
	f.lockExp = time.Now().Add(h.lockTTL)
	return true
}

// ExpireLock ends the lock of the item now, as the TTL of the host would. It reports false when the item does not exist.
func (h *Host) ExpireLock(id string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	f, ok := h.files[id]
	if !ok {
		return false
	}
	f.lock = ""
	return true
}

// SetCanWrite changes the write right of a user. The next CheckFileInfo answers UserCanWrite false, and a write call gets 401.
// It reports false when the user does not exist.
func (h *Host) SetCanWrite(userID string, canWrite bool) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	u, ok := h.users[userID]
	if !ok {
		return false
	}
	u.CanWrite = canWrite
	h.users[userID] = u
	return true
}

// ExpireToken makes the host forget token: each later call with it gets 403, as with an expired token.
func (h *Host) ExpireToken(token string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.tokens, token)
}
