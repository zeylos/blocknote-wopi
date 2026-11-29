// Package fakehost serves the fake WOPI host of the browser tests. It wraps
// wopitest.Host with the files, the users, the test endpoints, and the knobs
// that a test uses to make the host fail, slow down, lose a lock, or lose a
// token. The editor binary mounts it in process, and cmd/fakewopi serves it
// as its own process, so that the host survives a restart of the editor.
package fakehost

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/hostadapter"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
	"github.com/zeylos/blocknote-wopi/internal/wopitest"
)

// The path of the WOPI routes, and the id and the name of the file that exists at start.
const (
	BasePath = "/fakewopi/files"
	FileID   = "f-local"
	FileName = FileID + ".md"
	// TokenTTL is the default life of the session token that a launch asks for.
	TokenTTL = 10 * time.Hour

	foreignLockValue = "foreign-editor-lock"
)

// Operations lists the WOPI operations that the knobs and the counters name.
var Operations = []string{
	wopiclient.OpCheckFileInfo, wopiclient.OpGetFile, wopiclient.OpPutFile, wopiclient.OpLock,
	wopiclient.OpUnlockAndRelock, wopiclient.OpRefreshLock, wopiclient.OpUnlock, wopiclient.OpGetLock,
}

var writeOperations = map[string]bool{
	wopiclient.OpPutFile: true, wopiclient.OpLock: true, wopiclient.OpUnlockAndRelock: true,
	wopiclient.OpRefreshLock: true, wopiclient.OpUnlock: true, wopiclient.OpGetLock: true,
}

type failure struct {
	op        string
	file      string
	status    int
	remaining int
}

type opKey struct{ file, op string }

type readOnly struct{ reported bool }

// Host is the fake WOPI host: the files, the tokens, and the knobs.
type Host struct {
	wopi    *wopitest.Host
	handler http.Handler

	mu       sync.Mutex
	failures []*failure
	delays   map[opKey]time.Duration
	calls    map[opKey]int
	expired  map[string]bool
	minted   map[string]bool
	readOnly map[string]readOnly
}

// New builds the host with two writers (alice and carol), one reader (bob), and
// the empty file f-local.md, so that the first save uses the empty-file rule of
// PutFile. A launch or a test PUT makes the other files.
func New() *Host {
	wopi := wopitest.New(BasePath, hostadapter.LockTTL)
	wopi.AddUser(wopitest.User{ID: "alice", Name: "Alice", CanWrite: true})
	wopi.AddUser(wopitest.User{ID: "bob", Name: "Bob", CanWrite: false})
	wopi.AddUser(wopitest.User{ID: "carol", Name: "Carol", CanWrite: true})
	wopi.AddFile(FileID, FileName, "alice", nil)
	h := &Host{wopi: wopi, handler: wopi.Handler(), minted: map[string]bool{}}
	h.resetLocked()
	return h
}

// WOPI returns the host that holds the files, for a Go test that reads it.
func (h *Host) WOPI() *wopitest.Host { return h.wopi }

func (h *Host) resetLocked() {
	h.failures = nil
	h.delays = map[opKey]time.Duration{}
	h.calls = map[opKey]int{}
	h.expired = map[string]bool{}
	h.readOnly = map[string]readOnly{}
}

// Reset removes each knob and each counter. The files and the tokens stay.
func (h *Host) Reset() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.resetLocked()
}

// WOPIHandler serves the WOPI routes under BasePath through the knobs.
func (h *Host) WOPIHandler() http.Handler {
	return http.HandlerFunc(h.serveWOPI)
}

// operation names the WOPI operation of r, or "" when r is not one.
func operation(r *http.Request) (fileID, op string) {
	rest := strings.TrimPrefix(r.URL.Path, BasePath+"/")
	id, tail, hasTail := strings.Cut(rest, "/")
	override := r.Header.Get("X-WOPI-Override")
	switch {
	case r.Method == http.MethodGet && !hasTail:
		return id, wopiclient.OpCheckFileInfo
	case r.Method == http.MethodGet && tail == "contents":
		return id, wopiclient.OpGetFile
	case r.Method == http.MethodPost && tail == "contents" && override == "PUT":
		return id, wopiclient.OpPutFile
	case r.Method == http.MethodPost && !hasTail:
		switch override {
		case "LOCK":
			if r.Header.Get("X-WOPI-OldLock") != "" {
				return id, wopiclient.OpUnlockAndRelock
			}
			return id, wopiclient.OpLock
		case "GET_LOCK":
			return id, wopiclient.OpGetLock
		case "REFRESH_LOCK":
			return id, wopiclient.OpRefreshLock
		case "UNLOCK":
			return id, wopiclient.OpUnlock
		}
	}
	return id, ""
}

func (h *Host) serveWOPI(w http.ResponseWriter, r *http.Request) {
	fileID, op := operation(r)
	if op == "" {
		h.handler.ServeHTTP(w, r)
		return
	}
	token := r.URL.Query().Get("access_token")

	h.mu.Lock()
	h.calls[opKey{fileID, op}]++
	delay := h.delays[opKey{fileID, op}]
	if delay == 0 {
		delay = h.delays[opKey{"", op}]
	}
	h.mu.Unlock()

	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-r.Context().Done():
			return
		}
	}

	h.mu.Lock()
	tokenExpired := h.expired[token]
	status := h.nextFailureLocked(fileID, op)
	ro, isReadOnly := h.readOnly[fileID]
	h.mu.Unlock()

	switch {
	case tokenExpired:
		http.Error(w, "fakehost: access token expired", http.StatusForbidden)
	case status != 0:
		http.Error(w, "fakehost: injected status", status)
	case isReadOnly && writeOperations[op]:
		http.Error(w, "fakehost: the user cannot write", http.StatusUnauthorized)
	case isReadOnly && !ro.reported && op == wopiclient.OpCheckFileInfo:
		h.serveReadOnlyInfo(w, r)
	default:
		h.handler.ServeHTTP(w, r)
	}
}

// serveReadOnlyInfo answers CheckFileInfo of a file that the user can no longer write.
func (h *Host) serveReadOnlyInfo(w http.ResponseWriter, r *http.Request) {
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, r)
	body := rec.Body.Bytes()
	if rec.Code == http.StatusOK {
		var info wopiclient.FileInfo
		if err := json.Unmarshal(body, &info); err == nil {
			info.UserCanWrite, info.ReadOnly = false, true
			body, _ = json.Marshal(info)
		}
	}
	for k, v := range rec.Header() {
		w.Header()[k] = v
	}
	w.Header().Del("Content-Length")
	w.WriteHeader(rec.Code)
	_, _ = w.Write(body)
}

func (h *Host) nextFailureLocked(fileID, op string) int {
	for _, f := range h.failures {
		if f.remaining > 0 && f.op == op && (f.file == "" || f.file == fileID) {
			f.remaining--
			return f.status
		}
	}
	return 0
}

// FailNext makes the next count calls of op answer status, with no effect on the file.
// An empty file matches each file. A count of 0 removes the rules of op and file.
func (h *Host) FailNext(op, file string, status, count int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	kept := h.failures[:0]
	for _, f := range h.failures {
		if f.op != op || f.file != file {
			kept = append(kept, f)
		}
	}
	h.failures = kept
	if count > 0 {
		h.failures = append(h.failures, &failure{op: op, file: file, status: status, remaining: count})
	}
}

// Delay makes each call of op wait d before it runs. A d of 0 removes the delay.
func (h *Host) Delay(op, file string, d time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if d <= 0 {
		delete(h.delays, opKey{file, op})
		return
	}
	h.delays[opKey{file, op}] = d
}

// Calls counts the calls that arrived for each operation, also the ones that a knob made fail.
// An empty file sums all files.
func (h *Host) Calls(file string) map[string]int {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make(map[string]int, len(Operations))
	for _, op := range Operations {
		out[op] = 0
	}
	for k, n := range h.calls {
		if file == "" || k.file == file {
			out[k.op] += n
		}
	}
	return out
}

// ResetCalls sets the counters of file to 0, or all counters when file is empty.
func (h *Host) ResetCalls(file string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for k := range h.calls {
		if file == "" || k.file == file {
			delete(h.calls, k)
		}
	}
}

// SetCanWrite turns the write access of the users of file off or on. While it is off, each write
// call answers 401. CheckFileInfo says that the user cannot write, unless reported is true.
func (h *Host) SetCanWrite(file string, can, reported bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if can {
		delete(h.readOnly, file)
		return
	}
	h.readOnly[file] = readOnly{reported: reported}
}

// ExpireToken makes each call with token answer 403.
func (h *Host) ExpireToken(token string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.expired[token] = true
}

// ExpireAllTokens expires each token that a launch minted until now.
func (h *Host) ExpireAllTokens() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for t := range h.minted {
		h.expired[t] = true
	}
}

func (h *Host) mint(user, fileID string) string {
	token := h.wopi.MintToken(user, fileID)
	h.mu.Lock()
	h.minted[token] = true
	h.mu.Unlock()
	return token
}

// direct sends a WOPI call to the host with no knob, as the host itself.
func (h *Host) direct(fileID, override string, headers map[string]string) *httptest.ResponseRecorder {
	token := h.wopi.MintToken("alice", fileID)
	req := httptest.NewRequest(http.MethodPost, BasePath+"/"+fileID+"?access_token="+token, nil)
	req.Header.Set("X-WOPI-Override", override)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, req)
	return rec
}

// SetForeignLock makes another editor hold the lock of file. It replaces the lock of the server.
func (h *Host) SetForeignLock(file, value string) bool {
	if value == "" {
		value = foreignLockValue
	}
	if _, ok := h.wopi.Lock(file); !ok {
		return false
	}
	for range 5 {
		rec := h.direct(file, "LOCK", map[string]string{"X-WOPI-Lock": value})
		if rec.Code == http.StatusOK {
			return true
		}
		current := rec.Header().Get("X-WOPI-Lock")
		if current == value {
			return true
		}
		h.direct(file, "LOCK", map[string]string{"X-WOPI-Lock": value, "X-WOPI-OldLock": current})
	}
	return false
}

// ExpireLock removes the lock of file at once, as the host does when the lock reaches its end.
func (h *Host) ExpireLock(file string) bool {
	current, ok := h.wopi.Lock(file)
	if !ok {
		return false
	}
	if current != "" {
		h.direct(file, "UNLOCK", map[string]string{"X-WOPI-Lock": current})
	}
	return true
}
