// Package launch implements POST /launch, the action URL this service
// advertises in discovery. The WOPI host auto-submits a form to it to
// start an editor session.
package launch

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/pageheaders"
	"github.com/zeylos/blocknote-wopi/internal/session"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

const (
	apiBase = "/api"
	wsPath  = "/ws"

	configScriptOpen  = `<script type="application/json" id="mw-config">`
	configScriptClose = `</script>`
	configPlaceholder = configScriptOpen + "{}" + configScriptClose

	// maxSessionTTL caps how far in the future a minted session's exp
	// claim can sit, whatever access_token_ttl the host sent.
	maxSessionTTL = 10 * time.Hour
)

// fileIDPattern mirrors validFileID of internal/relay: the relay closes a
// JOIN with 4401 when the file id of the token is outside this charset, so a
// launch that derived such a fileID would succeed here and then never join its
// room. It is a local copy, to keep this package independent of internal/relay.
var fileIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

var (
	uuidShape     = regexp.MustCompile(`^(?i:[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})$`)
	canonicalUUID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

// CheckFileInfoer is the subset of wopiclient.Client the Handler calls to
// validate the WOPI access token live. wopiclient.Client satisfies it.
type CheckFileInfoer interface {
	CheckFileInfo(ctx context.Context, src, token string) (wopiclient.FileInfo, error)
}

// appConfig is the JSON blob the frontend reads out of the #mw-config
// script tag.
type appConfig struct {
	FileID       string `json:"fileId"`
	FileName     string `json:"fileName"`
	Editor       string `json:"editor"`
	TestHooks    bool   `json:"testHooks,omitempty"`
	UserID       string `json:"userId"`
	UserName     string `json:"userName"`
	CanWrite     bool   `json:"canWrite"`
	SessionToken string `json:"sessionToken"`
	APIBase      string `json:"apiBase"`
	WSPath       string `json:"wsPath"`
	// The image limits are set for the docs editor only.
	MaxImageBytes  int64 `json:"maxImageBytes,omitempty"`
	MaxImagePixels int64 `json:"maxImagePixels,omitempty"`
	// MaxMediaBytes limits one video, audio, or file asset. AssetBudget is the largest sum of the assets of one file.
	MaxMediaBytes int64 `json:"maxMediaBytes,omitempty"`
	AssetBudget   int64 `json:"assetBudget,omitempty"`
}

// Handler serves POST /launch. It validates the WOPI access token with a
// live, signed CheckFileInfo call, mints a session JWT that seals the
// token, and serves the SPA's index.html with the launch config injected.
type Handler struct {
	client         CheckFileInfoer
	sessions       *session.Manager
	staticFS       fs.FS
	allowedOrigins map[string]struct{}
	filesDirs      []string
	headers        pageheaders.Headers
	testHooks      bool
	maxImageBytes  int64
	maxImagePixels int64
	maxMediaBytes  int64
	assetBudget    int64
}

// Option changes the optional behaviour of a Handler.
type Option func(*Handler)

// WithTestHooks sets the testHooks key of the page configuration. Only the
// fake host mode uses it.
func WithTestHooks(on bool) Option {
	return func(h *Handler) { h.testHooks = on }
}

// WithFilesDir accepts a WOPISrc whose path ends with dir/{id}, in addition to /wopi/files/{id}. Only the
// fake host mode uses it.
func WithFilesDir(dir string) Option {
	return func(h *Handler) { h.filesDirs = append(h.filesDirs, dir) }
}

// WithImageLimits sets the image limits that the page configuration of the docs editor carries.
func WithImageLimits(maxBytes, maxPixels int64) Option {
	return func(h *Handler) { h.maxImageBytes, h.maxImagePixels = maxBytes, maxPixels }
}

// WithMediaLimits sets the limit of one media or file asset and the asset budget of one file, which the page
// configuration of the docs editor carries.
func WithMediaLimits(maxMediaBytes, assetBudget int64) Option {
	return func(h *Handler) { h.maxMediaBytes, h.assetBudget = maxMediaBytes, assetBudget }
}

// New builds a launch Handler. client performs the signed CheckFileInfo
// call; sessions mints the session JWT; staticFS is the embedded web
// bundle that holds index.html. allowedOrigins lists the WOPI host
// origins (scheme://host[:port]) a WOPISrc must match; an empty or nil
// list rejects every request.
func New(client CheckFileInfoer, sessions *session.Manager, staticFS fs.FS, allowedOrigins []string, opts ...Option) *Handler {
	set := make(map[string]struct{}, len(allowedOrigins))
	var canonical []string
	for _, o := range allowedOrigins {
		if normalized, err := normalizeOrigin(o); err == nil {
			set[normalized] = struct{}{}
			canonical = append(canonical, normalized)
		}
	}
	h := &Handler{
		client:         client,
		sessions:       sessions,
		staticFS:       staticFS,
		allowedOrigins: set,
		filesDirs:      []string{"/wopi/files"},
		headers:        pageheaders.New(canonical),
	}
	for _, opt := range opts {
		opt(h)
	}
	return h
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	wopiSrc, err := parseWOPISrc(r.URL.Query().Get("WOPISrc"))
	if err != nil {
		http.Error(w, "invalid or missing WOPISrc: "+err.Error(), http.StatusBadRequest)
		return
	}
	if !h.originAllowed(wopiSrc) {
		slog.Warn("launch: WOPISrc origin is not in the allowlist", "wopiSrc", wopiSrc)
		http.Error(w, "WOPISrc origin is not allowed", http.StatusForbidden)
		return
	}
	fileID, err := fileIDFromWOPISrc(wopiSrc, h.filesDirs)
	if err != nil {
		http.Error(w, "invalid WOPISrc: "+err.Error(), http.StatusBadRequest)
		return
	}

	if err := r.ParseForm(); err != nil {
		http.Error(w, "invalid launch form body", http.StatusBadRequest)
		return
	}
	accessToken := r.PostForm.Get("access_token")
	expiresAt, err := parseAccessTokenTTL(r.PostForm.Get("access_token_ttl"))
	if accessToken == "" || err != nil {
		http.Error(w, "missing or invalid access_token or access_token_ttl", http.StatusBadRequest)
		return
	}
	if maxExpiry := time.Now().Add(maxSessionTTL); expiresAt.After(maxExpiry) {
		expiresAt = maxExpiry
	}

	info, err := h.client.CheckFileInfo(r.Context(), wopiSrc, accessToken)
	if err != nil {
		writeCheckFileInfoError(w, err)
		return
	}

	editor, ok := editors.ForFileName(info.BaseFileName)
	if !ok {
		slog.Warn("launch: no editor for the file extension", "fileName", info.BaseFileName)
		http.Error(w, fmt.Sprintf("this editor cannot open %q: no editor exists for its file extension", info.BaseFileName),
			http.StatusUnsupportedMediaType)
		return
	}

	sessionToken, err := h.sessions.Mint(session.MintParams{
		FileID:      fileID,
		WOPISrc:     wopiSrc,
		UserID:      info.UserID,
		UserName:    info.UserFriendlyName,
		CanWrite:    info.UserCanWrite,
		AccessToken: accessToken,
		Editor:      editor,
		ExpiresAt:   expiresAt,
	})
	if err != nil {
		slog.Error("launch: mint session token", "error", err)
		http.Error(w, "internal error", http.StatusBadGateway)
		return
	}

	cfg := appConfig{
		FileID:       fileID,
		FileName:     info.BaseFileName,
		Editor:       editor,
		TestHooks:    h.testHooks,
		UserID:       info.UserID,
		UserName:     info.UserFriendlyName,
		CanWrite:     info.UserCanWrite,
		SessionToken: sessionToken,
		APIBase:      apiBase,
		WSPath:       wsPath,
	}
	if editor == editors.Docs {
		cfg.MaxImageBytes, cfg.MaxImagePixels = h.maxImageBytes, h.maxImagePixels
		cfg.MaxMediaBytes, cfg.AssetBudget = h.maxMediaBytes, h.assetBudget
	}
	page, err := h.renderPage(cfg)
	if err != nil {
		slog.Error("launch: render page", "error", err)
		http.Error(w, "internal error", http.StatusBadGateway)
		return
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	// A WOPI host frames the editor from its own page. Drive serves that
	// page from the same origin as its WOPI API, so the WOPI allowlist is
	// the correct frame-ancestors default. A deployment that needs a
	// separate value gets its own config var.
	h.headers.Set(w.Header())
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(page)
}

// writeCheckFileInfoError maps a CheckFileInfo failure to a launch
// response: a rejected token is a client-fixable 403, a proof failure
// and every other error are a 502, since both mean the service could
// not complete the launch against the WOPI host.
func writeCheckFileInfoError(w http.ResponseWriter, err error) {
	if _, ok := errors.AsType[wopiclient.ErrTokenRejected](err); ok {
		http.Error(w, "the WOPI access token was rejected", http.StatusForbidden)
		return
	}

	if _, ok := errors.AsType[wopiclient.ErrProofRejected](err); ok {
		slog.Error("launch: CheckFileInfo failed proof verification; the proof key likely mismatches the one the host's discovery config holds",
			"error", err)
		http.Error(w, "upstream WOPI host rejected the request", http.StatusBadGateway)
		return
	}

	slog.Error("launch: CheckFileInfo failed", "error", err)
	http.Error(w, "upstream WOPI host error", http.StatusBadGateway)
}

// renderPage injects cfg into a copy of index.html's #mw-config script tag.
func (h *Handler) renderPage(cfg appConfig) ([]byte, error) {
	page, err := fs.ReadFile(h.staticFS, "index.html")
	if err != nil {
		return nil, fmt.Errorf("read index.html: %w", err)
	}

	// json.Marshal escapes '<', '>', and '&' to \uXXXX by default, so a
	// host-supplied fileName can never inject a literal </script>.
	payload, err := json.Marshal(cfg)
	if err != nil {
		return nil, fmt.Errorf("marshal launch config: %w", err)
	}

	if !bytes.Contains(page, []byte(configPlaceholder)) {
		return nil, errors.New("index.html is missing the mw-config placeholder")
	}
	replacement := append(append([]byte(configScriptOpen), payload...), configScriptClose...)
	return bytes.Replace(page, []byte(configPlaceholder), replacement, 1), nil
}

// parseWOPISrc validates raw and returns its canonical form: the scheme and the host in lower case, no
// default port, and the path as the host sent it. The session, the room, and the WOPI calls use this form only.
func parseWOPISrc(raw string) (string, error) {
	if raw == "" {
		return "", errors.New("WOPISrc is required")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("parse WOPISrc: %w", err)
	}
	if u.Scheme == "" || u.Host == "" {
		return "", errors.New("WOPISrc must be an absolute URL")
	}
	if u.User != nil || strings.ContainsAny(raw, "?#") {
		return "", errors.New("WOPISrc must have no user information, query, or fragment")
	}
	if u.RawPath != "" {
		return "", errors.New("WOPISrc path must have no percent-encoded character")
	}
	return pageheaders.Origin(u) + u.EscapedPath(), nil
}

// filePathDir returns the path of wopiSrc with no final "/" and the file id that ends it. It
// rejects an empty, ".", or ".." segment: two spellings of one path must not name one file.
func filePathDir(wopiSrc string) (dir, id string, err error) {
	u, err := url.Parse(wopiSrc)
	if err != nil {
		return "", "", fmt.Errorf("parse WOPISrc: %w", err)
	}
	p := strings.TrimSuffix(u.Path, "/")
	if !strings.HasPrefix(p, "/") {
		return "", "", errors.New("WOPISrc carries no file id")
	}
	for seg := range strings.SplitSeq(p[1:], "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", "", errors.New("WOPISrc path has an empty, \".\", or \"..\" segment")
		}
	}
	return path.Dir(p), path.Base(p), nil
}

// fileIDFromWOPISrc reads the WOPI file id off the end of the WOPISrc
// path, e.g. .../api/v1.0/wopi/files/{id} -> {id}. The path must end with
// one of the filesDirs. It rejects an id outside fileIDPattern's charset: the
// relay would refuse the JOIN later, after the session is already minted.
func fileIDFromWOPISrc(wopiSrc string, filesDirs []string) (string, error) {
	dir, id, err := filePathDir(wopiSrc)
	if err != nil {
		return "", err
	}
	if !slices.ContainsFunc(filesDirs, func(d string) bool { return strings.HasSuffix(dir, d) }) {
		return "", errors.New("WOPISrc path must end with /wopi/files/{id}")
	}
	if !fileIDPattern.MatchString(id) {
		return "", fmt.Errorf("WOPISrc file id %q has an unsupported character set", id)
	}
	if uuidShape.MatchString(id) && !canonicalUUID.MatchString(id) {
		return "", fmt.Errorf("WOPISrc file id %q is a UUID that is not in lower case with hyphens", id)
	}
	return id, nil
}

// parseAccessTokenTTL reads access_token_ttl, an absolute Unix epoch
// timestamp in milliseconds, not a duration. A non-future value is
// rejected: it cannot seed a usable session, and
// letting it through would mint a session that starts already expired.
func parseAccessTokenTTL(raw string) (time.Time, error) {
	millis, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return time.Time{}, fmt.Errorf("parse access_token_ttl: %w", err)
	}
	ttl := time.UnixMilli(millis)
	if !ttl.After(time.Now()) {
		return time.Time{}, errors.New("access_token_ttl must be in the future")
	}
	return ttl, nil
}

// originAllowed reports whether wopiSrc's origin is in the configured
// allowlist.
func (h *Handler) originAllowed(wopiSrc string) bool {
	origin, err := normalizeOrigin(wopiSrc)
	if err != nil {
		return false
	}
	_, ok := h.allowedOrigins[origin]
	return ok
}

// normalizeOrigin extracts scheme://host[:port] from raw (a bare origin
// or a full URL; any path or query is ignored) in canonical form, so an
// origin comparison does not depend on the case or on a default port.
func normalizeOrigin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("parse origin: %w", err)
	}
	if u.Scheme == "" || u.Host == "" {
		return "", errors.New("origin must include a scheme and a host")
	}
	return pageheaders.Origin(u), nil
}
