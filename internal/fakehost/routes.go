package fakehost

import (
	"encoding/json"
	"fmt"
	"html/template"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/editors"
)

// maxFileBytes limits the body of PUT /fakewopi/_file: the default MAX_DOCS_BYTES (100 MiB) plus a margin.
const maxFileBytes = 112 << 20

// fileNamePattern is a safe file name with an extension that has an editor.
var fileNamePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,48}\.[A-Za-z0-9]{1,16}$`)

// IsLoopbackURL reports whether the host of rawURL is "localhost" or an IP
// literal in the loopback range.
func IsLoopbackURL(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// FileIDOf derives the file id from a valid file name: the dot becomes a dash,
// so that two names with another extension never share an id. f-local.md keeps
// its historical id.
func FileIDOf(name string) string {
	if name == FileName {
		return FileID
	}
	return strings.Replace(name, ".", "-", 1)
}

// fileParam reads and checks the ?file= parameter. It defaults to f-local.md.
func fileParam(r *http.Request) (name, id string, err error) {
	name = r.URL.Query().Get("file")
	if name == "" {
		name = FileName
	}
	if !fileNamePattern.MatchString(name) {
		return "", "", fmt.Errorf("wopitest: ?file= %q must look like name.ext with letters, digits, _ or -", name)
	}
	if _, ok := editors.ForFileName(name); !ok {
		return "", "", fmt.Errorf("wopitest: ?file= %q has an extension with no editor", name)
	}
	return name, FileIDOf(name), nil
}

// optionalFileID reads ?file= for a knob: an empty value means each file.
func optionalFileID(r *http.Request) (string, error) {
	if r.URL.Query().Get("file") == "" {
		return "", nil
	}
	_, id, err := fileParam(r)
	return id, err
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

// Mount wires the WOPI routes and the test endpoints onto mux. publicURL is the
// address of this host in the WOPISrc of a launch.
//
//	GET    /fakewopi/launch?user=&file=&ttl=&editor=   launch form; editor is the loopback URL of the editor that gets the POST
//	GET    /fakewopi/_state?file=                      size, version, putCount, hash
//	PUT    /fakewopi/_file?file=                       change the bytes from outside (the version moves)
//	GET    /fakewopi/_file?file=                       the bytes
//	GET    /fakewopi/_calls?file=                      the count of calls for each operation
//	DELETE /fakewopi/_calls?file=                      set the counters to 0
//	POST   /fakewopi/_fail?op=&status=&count=&file=    the next count calls of op answer status (count 0 removes the rule)
//	POST   /fakewopi/_delay?op=&ms=&file=              each call of op waits ms (0 removes the delay)
//	POST   /fakewopi/_lock?file=&value=                another editor takes the lock
//	GET    /fakewopi/_lock?file=                       the lock value of the file
//	DELETE /fakewopi/_lock?file=                       the lock expires now
//	POST   /fakewopi/_can-write?file=&value=0|1&reported=0|1   write access of the users
//	POST   /fakewopi/_expire-token?token=|all=1        each call with the token answers 403
//	POST   /fakewopi/_reset                            remove each knob and each counter
func (h *Host) Mount(mux *http.ServeMux, publicURL string) {
	mux.Handle(BasePath+"/", h.WOPIHandler())
	mux.HandleFunc("GET /fakewopi/launch", h.handleLaunch(publicURL))
	mux.HandleFunc("GET /fakewopi/_state", h.handleState)
	mux.HandleFunc("PUT /fakewopi/_file", h.handleFilePut)
	mux.HandleFunc("GET /fakewopi/_file", h.handleFileGet)
	mux.HandleFunc("GET /fakewopi/_calls", h.handleCalls)
	mux.HandleFunc("DELETE /fakewopi/_calls", h.handleCallsReset)
	mux.HandleFunc("POST /fakewopi/_fail", h.handleFail)
	mux.HandleFunc("POST /fakewopi/_delay", h.handleDelay)
	mux.HandleFunc("POST /fakewopi/_lock", h.handleLockSet)
	mux.HandleFunc("GET /fakewopi/_lock", h.handleLockGet)
	mux.HandleFunc("DELETE /fakewopi/_lock", h.handleLockExpire)
	mux.HandleFunc("POST /fakewopi/_can-write", h.handleCanWrite)
	mux.HandleFunc("POST /fakewopi/_expire-token", h.handleExpireToken)
	mux.HandleFunc("POST /fakewopi/_reset", func(w http.ResponseWriter, _ *http.Request) {
		h.Reset()
		w.WriteHeader(http.StatusNoContent)
	})
}

type launchPage struct {
	Action      string
	AccessToken string
	TTLMillis   int64
}

// launchTemplate auto-submits on load, exactly like the hidden iframe
// form the WOPI host posts in production; html/template escapes every
// field, so this stays safe even though every value here is server-minted.
var launchTemplate = template.Must(template.New("fake-launch").Parse(`<!DOCTYPE html>
<html><head><title>fake WOPI launch</title></head>
<body>
<form id="f" method="POST" action="{{.Action}}">
<input type="hidden" name="access_token" value="{{.AccessToken}}">
<input type="hidden" name="access_token_ttl" value="{{.TTLMillis}}">
</form>
<script>document.getElementById('f').submit()</script>
</body></html>
`))

// handleLaunch serves the auto-submitting form a WOPI host normally
// posts from its iframe: a WOPISrc query parameter plus access_token and
// access_token_ttl form fields, POSTed straight to /launch of the editor.
func (h *Host) handleLaunch(publicURL string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		userID := r.URL.Query().Get("user")
		if userID != "alice" && userID != "bob" && userID != "carol" {
			http.Error(w, "wopitest: ?user= must be alice, bob, or carol", http.StatusBadRequest)
			return
		}
		name, fileID, err := fileParam(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		editorURL := strings.TrimSuffix(r.URL.Query().Get("editor"), "/")
		if editorURL != "" && !IsLoopbackURL(editorURL) {
			http.Error(w, "wopitest: ?editor= must be a loopback URL", http.StatusBadRequest)
			return
		}
		if !h.wopi.EnsureFile(fileID, name, "alice") {
			http.Error(w, "wopitest: the file id of "+name+" belongs to another file name", http.StatusConflict)
			return
		}

		ttl := TokenTTL
		if raw := r.URL.Query().Get("ttl"); raw != "" {
			seconds, err := strconv.Atoi(raw)
			if err != nil || seconds <= 0 {
				http.Error(w, "wopitest: ?ttl= must be an integer above 0 (seconds)", http.StatusBadRequest)
				return
			}
			ttl = time.Duration(seconds) * time.Second
		}

		token := h.mint(userID, fileID)
		wopiSrc := publicURL + BasePath + "/" + fileID

		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_ = launchTemplate.Execute(w, launchPage{
			Action:      editorURL + "/launch?" + url.Values{"WOPISrc": {wopiSrc}}.Encode(),
			AccessToken: token,
			TTLMillis:   time.Now().Add(ttl).UnixMilli(),
		})
	}
}

// handleState reports the fake file's live size, version, PutFile call
// count, and hash of the bytes, so a test can poll for a save landing instead
// of sleeping past the client's REST save cadence. ?file= names the file.
func (h *Host) handleState(w http.ResponseWriter, r *http.Request) {
	_, id, err := fileParam(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	stats, ok := h.wopi.Stats(id)
	if !ok {
		http.NotFound(w, r)
		return
	}
	writeJSON(w, stats)
}

// handleFilePut sets the bytes of a fake file, and creates the file when
// it does not exist. It simulates a change by another application: it takes no
// lock and no token, and the version of the file changes with the bytes, so the
// conflict detection of the room manager sees the change. It does not count as
// a PutFile call.
func (h *Host) handleFilePut(w http.ResponseWriter, r *http.Request) {
	name, id, err := fileParam(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxFileBytes))
	if err != nil {
		http.Error(w, "wopitest: read request body: "+err.Error(), http.StatusRequestEntityTooLarge)
		return
	}
	if !h.wopi.EnsureFile(id, name, "alice") {
		http.Error(w, "wopitest: the file id of "+name+" belongs to another file name", http.StatusConflict)
		return
	}
	h.wopi.Overwrite(id, body)
	stats, _ := h.wopi.Stats(id)
	writeJSON(w, stats)
}

// handleFileGet returns the bytes that the fake host holds for a file.
func (h *Host) handleFileGet(w http.ResponseWriter, r *http.Request) {
	_, id, err := fileParam(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	content, ok := h.wopi.Content(id)
	if !ok {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	_, _ = w.Write(content)
}

func (h *Host) handleCalls(w http.ResponseWriter, r *http.Request) {
	id, err := optionalFileID(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, h.Calls(id))
}

func (h *Host) handleCallsReset(w http.ResponseWriter, r *http.Request) {
	id, err := optionalFileID(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	h.ResetCalls(id)
	w.WriteHeader(http.StatusNoContent)
}

func opParam(r *http.Request) (string, error) {
	op := r.URL.Query().Get("op")
	if !slices.Contains(Operations, op) {
		return "", fmt.Errorf("wopitest: ?op= must be one of %s", strings.Join(Operations, ", "))
	}
	return op, nil
}

func (h *Host) handleFail(w http.ResponseWriter, r *http.Request) {
	op, err := opParam(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	id, err := optionalFileID(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	status, errStatus := strconv.Atoi(r.URL.Query().Get("status"))
	count, errCount := 1, error(nil)
	if raw := r.URL.Query().Get("count"); raw != "" {
		count, errCount = strconv.Atoi(raw)
	}
	if errCount != nil || count < 0 || (count > 0 && (errStatus != nil || status < 400 || status > 599)) {
		http.Error(w, "wopitest: ?status= must be 400 to 599 and ?count= an integer of 0 or more", http.StatusBadRequest)
		return
	}
	h.FailNext(op, id, status, count)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Host) handleDelay(w http.ResponseWriter, r *http.Request) {
	op, err := opParam(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	id, err := optionalFileID(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	ms, err := strconv.Atoi(r.URL.Query().Get("ms"))
	if err != nil || ms < 0 || ms > 60_000 {
		http.Error(w, "wopitest: ?ms= must be an integer from 0 to 60000", http.StatusBadRequest)
		return
	}
	h.Delay(op, id, time.Duration(ms)*time.Millisecond)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Host) handleLockSet(w http.ResponseWriter, r *http.Request) {
	_, id, err := fileParam(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if !h.SetForeignLock(id, r.URL.Query().Get("value")) {
		http.Error(w, "wopitest: the lock was not taken", http.StatusNotFound)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Host) handleLockGet(w http.ResponseWriter, r *http.Request) {
	_, id, err := fileParam(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	lock, ok := h.wopi.Lock(id)
	if !ok {
		http.NotFound(w, r)
		return
	}
	writeJSON(w, map[string]string{"lock": lock})
}

func (h *Host) handleLockExpire(w http.ResponseWriter, r *http.Request) {
	_, id, err := fileParam(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if !h.ExpireLock(id) {
		http.NotFound(w, r)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Host) handleCanWrite(w http.ResponseWriter, r *http.Request) {
	_, id, err := fileParam(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	q := r.URL.Query()
	h.SetCanWrite(id, q.Get("value") != "0", q.Get("reported") == "1")
	w.WriteHeader(http.StatusNoContent)
}

func (h *Host) handleExpireToken(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	switch {
	case q.Get("all") == "1":
		h.ExpireAllTokens()
	case q.Get("token") != "":
		h.ExpireToken(q.Get("token"))
	default:
		http.Error(w, "wopitest: give ?token= or ?all=1", http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
