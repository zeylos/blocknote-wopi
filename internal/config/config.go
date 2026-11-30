// Package config loads and validates the service configuration.
package config

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
	"github.com/zeylos/blocknote-wopi/internal/editors"
	"github.com/zeylos/blocknote-wopi/internal/pageheaders"
	"github.com/zeylos/blocknote-wopi/internal/peers"
)

const envPrefix = "BLOCKNOTE_WOPI_"

// DefaultListenAddr is the LISTEN_ADDR default. The healthcheck mode in
// cmd/blocknote-wopi reuses it, so the two stay in step.
const DefaultListenAddr = ":8080"

// DefaultShutdownTimeout is the SHUTDOWN_TIMEOUT default. The app package uses it for a Config that did not come from Load.
const DefaultShutdownTimeout = 150 * time.Second

// DefaultMaxMediaBytes is the MAX_MEDIA_BYTES default: 50 MiB, raised to the image limit and lowered to the
// asset budget, so that a valid older configuration stays valid. Only a value that the operator sets can fail the check.
func DefaultMaxMediaBytes(maxImage, maxDocs int64) int64 {
	return min(max(defaultMaxMediaBytes, maxImage), docsfile.AssetBudgetOf(maxDocs))
}

// DefaultRestoreWindow is the RESTORE_WINDOW default. The window counts from the first request to the process. It is above the largest reconnect delay of a page with a document (3 s).
const DefaultRestoreWindow = 5 * time.Second

// DefaultUploadSlotWait is the UPLOAD_SLOT_WAIT default. It stays below the 60 s read timeout that proxies often set.
const DefaultUploadSlotWait = 45 * time.Second

// DefaultRestoreSeedTimeout is the RESTORE_SEED_TIMEOUT default.
const DefaultRestoreSeedTimeout = 10 * time.Second

// fakeHostListenAddr is the LISTEN_ADDR default in fake host mode. The fake host has no
// authentication, so by default it listens on the loopback interface only.
const fakeHostListenAddr = "127.0.0.1:8080"

const (
	defaultPublicURL         = "http://localhost:8080"
	defaultProofKeyPath      = "/var/lib/blocknote-wopi/proof-key.pem"
	defaultMaxDocumentBytes  = 50 * 1024 * 1024
	defaultMaxImageBytes     = 10 * 1024 * 1024
	defaultMaxMediaBytes     = 50 * 1024 * 1024
	defaultMaxDocsBytes      = 100 * 1024 * 1024
	defaultMaxImagePixels    = 50_000_000
	maxDocsLimit             = 2 << 30
	defaultExtensions        = "md,txt,docs"
	defaultAppName           = "blocknote"
	sessionSecretRandomBytes = 32
	minSessionSecretBytes    = 32
)

var (
	appNamePattern   = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
	extensionPattern = regexp.MustCompile(`^[a-z0-9]{1,16}$`)
)

// Config holds every setting the service reads at boot.
type Config struct {
	ListenAddr       string
	PublicURL        string
	SessionSecret    string
	ProofKeyPath     string
	MaxDocumentBytes int64
	// MaxImageBytes limits one image that a writer uploads to a .docs file.
	MaxImageBytes int64
	// MaxMediaBytes limits one video, audio, or file asset that a writer uploads to a .docs file.
	MaxMediaBytes int64
	// MaxImagePixels limits the count of pixels of one image of a .docs file.
	MaxImagePixels int64
	// MaxDocsBytes limits a .docs file on the host, and the sum of the assets of one room.
	MaxDocsBytes int64
	// ShutdownTimeout bounds the flush of the dirty rooms at shutdown. It bounds the stop of the
	// HTTP server too, so a shutdown takes at most twice this time.
	ShutdownTimeout time.Duration
	// RestoreWindow is the time after the first request to the process in which a room with no history waits for a page
	// that can restore its own document, before it starts a seed from the host file. Zero turns the wait off.
	RestoreWindow time.Duration
	// RestoreSeedTimeout is the time that a restore seed can take with no update of the seeder. The relay
	// never uses a value above its seed timeout.
	RestoreSeedTimeout time.Duration
	// UploadSlotWait is the longest time that an upload of a large body waits for a free slot of its room before it gets 429.
	UploadSlotWait time.Duration
	// AppName is the name of the <app> element in the discovery XML.
	AppName string
	// Extensions lists the file extensions (lowercase, no dot) that
	// discovery publishes an edit action for.
	Extensions []string
	// AllowedWOPIOrigins lists the WOPI host origins (scheme://host[:port])
	// that /launch accepts a WOPISrc from. Empty means /launch refuses
	// every request; see BLOCKNOTE_WOPI_WOPI_ALLOWED_ORIGINS.
	AllowedWOPIOrigins []string
	// DNSPeers is the raw "<host>:<port>" DNS peer spec; the internal/peers
	// package resolves it. Empty disables multi-replica routing.
	DNSPeers string
	// Peers is the comma-separated list of peer URLs of the static source.
	Peers string
	// PeersFile is the path of the file with the peer URLs of the file source.
	PeersFile string
	// PeerSelf is the URL of this replica as the other replicas reach it. Required when one peer
	// source is set.
	PeerSelf string
}

// Load reads the config from environment variables and validates it.
// It reads the session secret from SESSION_SECRET_FILE when that
// variable is set, and it rejects SESSION_SECRET and
// SESSION_SECRET_FILE together. It generates a random SessionSecret
// and logs a warning when neither is set.
func Load() (Config, error) {
	defaultListen := DefaultListenAddr
	if os.Getenv(envPrefix+"FAKE_HOST") == "1" {
		defaultListen = fakeHostListenAddr
	}
	origins, err := parseOriginList(getEnv("WOPI_ALLOWED_ORIGINS", ""))
	if err != nil {
		return Config{}, err
	}
	cfg := Config{
		ListenAddr:         getEnv("LISTEN_ADDR", defaultListen),
		PublicURL:          getEnv("PUBLIC_URL", defaultPublicURL),
		SessionSecret:      getEnv("SESSION_SECRET", ""),
		ProofKeyPath:       getEnv("PROOF_KEY_PATH", defaultProofKeyPath),
		AllowedWOPIOrigins: origins,
		DNSPeers:           getEnv("DNS_PEERS", ""),
		Peers:              getEnv("PEERS", ""),
		PeersFile:          getEnv("PEERS_FILE", ""),
		PeerSelf:           getEnv("PEER_SELF", ""),
		AppName:            getEnv("APP_NAME", defaultAppName),
		Extensions:         parseExtensionList(getEnv("EXTENSIONS", defaultExtensions)),
	}
	sessionSecretFile := getEnv("SESSION_SECRET_FILE", "")

	if len(cfg.AllowedWOPIOrigins) == 0 {
		slog.Warn("no WOPI allowed origins configured; /launch will refuse every request",
			"env", envPrefix+"WOPI_ALLOWED_ORIGINS")
	}

	if err := cfg.loadLimits(); err != nil {
		return Config{}, err
	}

	if err := cfg.loadSessionSecret(sessionSecretFile); err != nil {
		return Config{}, err
	}

	if err := cfg.validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func (c *Config) loadLimits() error {
	var err error
	if c.MaxDocumentBytes, err = getEnvInt64("MAX_DOCUMENT_BYTES", defaultMaxDocumentBytes); err != nil {
		return err
	}

	if c.MaxImageBytes, err = getEnvInt64("MAX_IMAGE_BYTES", defaultMaxImageBytes); err != nil {
		return err
	}
	if _, set := os.LookupEnv(envPrefix + "MAX_MEDIA_BYTES"); set {
		if c.MaxMediaBytes, err = getEnvInt64("MAX_MEDIA_BYTES", 0); err != nil {
			return err
		}
	}
	if c.MaxImagePixels, err = getEnvInt64("MAX_IMAGE_PIXELS", defaultMaxImagePixels); err != nil {
		return err
	}
	if c.MaxDocsBytes, err = getEnvInt64("MAX_DOCS_BYTES", defaultMaxDocsBytes); err != nil {
		return err
	}
	if _, set := os.LookupEnv(envPrefix + "MAX_MEDIA_BYTES"); !set {
		c.MaxMediaBytes = DefaultMaxMediaBytes(c.MaxImageBytes, c.MaxDocsBytes)
	}
	if c.ShutdownTimeout, err = getEnvDuration("SHUTDOWN_TIMEOUT", DefaultShutdownTimeout); err != nil {
		return err
	}
	if c.RestoreWindow, err = getEnvDuration("RESTORE_WINDOW", DefaultRestoreWindow); err != nil {
		return err
	}
	if c.RestoreSeedTimeout, err = getEnvDuration("RESTORE_SEED_TIMEOUT", DefaultRestoreSeedTimeout); err != nil {
		return err
	}
	if c.UploadSlotWait, err = getEnvDuration("UPLOAD_SLOT_WAIT", DefaultUploadSlotWait); err != nil {
		return err
	}
	return nil
}

func (c *Config) loadSessionSecret(sessionSecretFile string) error {
	if c.SessionSecret != "" && sessionSecretFile != "" {
		return fmt.Errorf("set only one of %sSESSION_SECRET or %sSESSION_SECRET_FILE", envPrefix, envPrefix)
	}

	if c.SessionSecret == "" && sessionSecretFile != "" {
		secret, err := os.ReadFile(sessionSecretFile)
		if err != nil {
			return fmt.Errorf("%sSESSION_SECRET_FILE: read %q: %w", envPrefix, sessionSecretFile, err)
		}
		// A mounted Secret file usually ends with a newline that is not part of the secret.
		trimmed := strings.TrimSpace(string(secret))
		if trimmed == "" {
			return fmt.Errorf("%sSESSION_SECRET_FILE: %q holds no secret", envPrefix, sessionSecretFile)
		}
		if len(trimmed) < minSessionSecretBytes {
			return fmt.Errorf("%sSESSION_SECRET_FILE: the secret must be at least %d bytes", envPrefix, minSessionSecretBytes)
		}
		c.SessionSecret = trimmed
	}

	if c.SessionSecret == "" {
		secret, err := randomSecret()
		if err != nil {
			return fmt.Errorf("generate random session secret: %w", err)
		}
		c.SessionSecret = secret
		slog.Warn("no session secret set, generated a random one for this run; sessions do not survive a restart, so a page cannot restore its document after a restart",
			"env", envPrefix+"SESSION_SECRET")
	}
	return nil
}

// validate checks cfg and normalizes PublicURL and PeerSelf by stripping a
// trailing slash, so route building elsewhere can always append a path
// unchanged.
func (c *Config) validate() error {
	if err := c.validateRequiredFields(); err != nil {
		return err
	}
	if err := c.validateSizeLimits(); err != nil {
		return err
	}
	if err := c.validateDiscovery(); err != nil {
		return err
	}
	if slices.Contains(c.Extensions, "docs") && c.MaxDocumentBytes >= c.MaxDocsBytes {
		return fmt.Errorf("%sMAX_DOCUMENT_BYTES must be below %sMAX_DOCS_BYTES when %sEXTENSIONS holds docs", envPrefix, envPrefix, envPrefix)
	}
	return c.validatePeers()
}

// validateRequiredFields checks ListenAddr, PublicURL, and ProofKeyPath, and
// normalizes PublicURL by stripping a trailing slash.
func (c *Config) validateRequiredFields() error {
	if c.ListenAddr == "" {
		return fmt.Errorf("%sLISTEN_ADDR must not be empty", envPrefix)
	}
	if c.PublicURL == "" {
		return fmt.Errorf("%sPUBLIC_URL must not be empty", envPrefix)
	}
	parsedURL, err := url.Parse(c.PublicURL)
	if err != nil {
		return fmt.Errorf("%sPUBLIC_URL: invalid URL %q: %w", envPrefix, c.PublicURL, err)
	}
	if parsedURL.Scheme == "" || parsedURL.Host == "" {
		return fmt.Errorf("%sPUBLIC_URL must be an absolute URL, got %q", envPrefix, c.PublicURL)
	}
	c.PublicURL = strings.TrimSuffix(c.PublicURL, "/")
	if c.ProofKeyPath == "" {
		return fmt.Errorf("%sPROOF_KEY_PATH must not be empty", envPrefix)
	}
	return nil
}

// validateSizeLimits checks the size limits and SessionSecret against
// their floors.
func (c *Config) validateSizeLimits() error {
	if c.MaxDocumentBytes <= 0 {
		return fmt.Errorf("%sMAX_DOCUMENT_BYTES must be positive", envPrefix)
	}
	if c.MaxImageBytes <= 0 {
		return fmt.Errorf("%sMAX_IMAGE_BYTES must be positive", envPrefix)
	}
	if c.MaxImagePixels <= 0 {
		return fmt.Errorf("%sMAX_IMAGE_PIXELS must be positive", envPrefix)
	}
	if c.MaxDocsBytes <= 0 {
		return fmt.Errorf("%sMAX_DOCS_BYTES must be positive", envPrefix)
	}
	if c.MaxDocsBytes > maxDocsLimit {
		return fmt.Errorf("%sMAX_DOCS_BYTES must not be above %d", envPrefix, int64(maxDocsLimit))
	}
	if c.MaxMediaBytes <= 0 {
		return fmt.Errorf("%sMAX_MEDIA_BYTES must be positive", envPrefix)
	}
	if c.ShutdownTimeout <= 0 {
		return fmt.Errorf("%sSHUTDOWN_TIMEOUT must be positive", envPrefix)
	}
	if c.RestoreWindow < 0 {
		return fmt.Errorf("%sRESTORE_WINDOW must not be negative", envPrefix)
	}
	if c.RestoreSeedTimeout <= 0 {
		return fmt.Errorf("%sRESTORE_SEED_TIMEOUT must be positive", envPrefix)
	}
	if c.UploadSlotWait <= 0 {
		return fmt.Errorf("%sUPLOAD_SLOT_WAIT must be positive", envPrefix)
	}
	if err := c.validateAssetLimits(); err != nil {
		return err
	}
	return c.validateSessionSecret()
}

func (c *Config) validateAssetLimits() error {
	if c.MaxImageBytes > c.MaxDocsBytes {
		return fmt.Errorf("%sMAX_IMAGE_BYTES must not be above %sMAX_DOCS_BYTES", envPrefix, envPrefix)
	}
	budget := docsfile.AssetBudgetOf(c.MaxDocsBytes)
	if c.MaxMediaBytes < min(c.MaxImageBytes, budget) {
		if c.MaxImageBytes > budget {
			return fmt.Errorf("%sMAX_MEDIA_BYTES must equal the asset budget (%d bytes: %sMAX_DOCS_BYTES minus the reserve for document.json), because %sMAX_IMAGE_BYTES is above it", envPrefix, budget, envPrefix, envPrefix)
		}
		return fmt.Errorf("%sMAX_MEDIA_BYTES must not be below %sMAX_IMAGE_BYTES", envPrefix, envPrefix)
	}
	if c.MaxMediaBytes > budget {
		return fmt.Errorf("%sMAX_MEDIA_BYTES must not be above the asset budget (%d bytes: %sMAX_DOCS_BYTES minus the reserve for document.json)", envPrefix, budget, envPrefix)
	}
	return nil
}

func (c *Config) validateSessionSecret() error {
	if len(c.SessionSecret) < minSessionSecretBytes {
		return fmt.Errorf("%sSESSION_SECRET must be at least %d bytes", envPrefix, minSessionSecretBytes)
	}
	if isPlaceholderSecret(c.SessionSecret) {
		return fmt.Errorf("%sSESSION_SECRET is a known placeholder or one repeated character; create a secret with: openssl rand -hex 32", envPrefix)
	}
	return nil
}

// placeholderWords are the words of the example values that people copy without a change.
var placeholderWords = []string{
	"changeme", "changeit", "replaceme", "yoursecret", "yoursecrethere", "secret", "password", "placeholder", "example",
}

// isPlaceholderSecret tells if s is one character repeated, or if s is one placeholder word repeated.
// Case, "-", "_", and spaces do not count, so "Change-Me-change_me" is a placeholder too.
func isPlaceholderSecret(s string) bool {
	if s == "" {
		return false
	}
	first, _ := utf8.DecodeRuneInString(s)
	if strings.Trim(s, string(first)) == "" {
		return true
	}
	norm := strings.ToLower(strings.NewReplacer("-", "", "_", "", " ", "").Replace(s))
	for _, w := range placeholderWords {
		if norm != "" && len(norm)%len(w) == 0 && strings.Repeat(w, len(norm)/len(w)) == norm {
			return true
		}
	}
	return false
}

// validateDiscovery checks AppName and Extensions.
func (c *Config) validateDiscovery() error {
	if strings.TrimSpace(c.AppName) == "" {
		return fmt.Errorf("%sAPP_NAME must not be empty", envPrefix)
	}
	if !appNamePattern.MatchString(c.AppName) {
		return fmt.Errorf("%sAPP_NAME %q must match %s", envPrefix, c.AppName, appNamePattern)
	}
	if len(c.Extensions) == 0 {
		return fmt.Errorf("%sEXTENSIONS must list at least one extension", envPrefix)
	}
	for _, ext := range c.Extensions {
		if !extensionPattern.MatchString(ext) {
			return fmt.Errorf("%sEXTENSIONS: extension %q must match %s", envPrefix, ext, extensionPattern)
		}
		if _, ok := editors.ForExtension(ext); !ok {
			return fmt.Errorf("%sEXTENSIONS: extension %q has no editor (known: %s)", envPrefix, ext, strings.Join(editors.Extensions(), ","))
		}
	}
	return nil
}

// validatePeers checks the peer source settings and normalizes PeerSelf.
func (c *Config) validatePeers() error {
	sources := 0
	for _, v := range []string{c.DNSPeers, c.Peers, c.PeersFile} {
		if v != "" {
			sources++
		}
	}
	if sources > 1 {
		return fmt.Errorf("at most one of %sDNS_PEERS, %sPEERS, and %sPEERS_FILE can be set", envPrefix, envPrefix, envPrefix)
	}
	if sources == 0 {
		if c.PeerSelf != "" {
			return fmt.Errorf("%sPEER_SELF is set but none of %sDNS_PEERS, %sPEERS, and %sPEERS_FILE is set", envPrefix, envPrefix, envPrefix, envPrefix)
		}
		return nil
	}
	if c.PeerSelf == "" {
		return fmt.Errorf("%sPEER_SELF must be set when a peer source is set", envPrefix)
	}
	self, err := peers.NormalizeURL(c.PeerSelf)
	if err != nil {
		return fmt.Errorf("%sPEER_SELF: %w", envPrefix, err)
	}
	c.PeerSelf = self
	switch {
	case c.Peers != "":
		return c.validatePeerList()
	case c.PeersFile != "":
		if _, err := peers.ReadListFile(c.PeersFile); err != nil {
			return fmt.Errorf("%sPEERS_FILE: %w", envPrefix, err)
		}
	}
	return nil
}

func (c *Config) validatePeerList() error {
	list, err := peers.ParseList(c.Peers)
	if err != nil {
		return fmt.Errorf("%sPEERS: %w", envPrefix, err)
	}
	if !slices.Contains(list, c.PeerSelf) {
		return fmt.Errorf("%sPEER_SELF %q must be one of %sPEERS", envPrefix, c.PeerSelf, envPrefix)
	}
	return nil
}

func getEnv(name, fallback string) string {
	if v, ok := os.LookupEnv(envPrefix + name); ok {
		return v
	}
	return fallback
}

func getEnvInt64(name string, fallback int64) (int64, error) {
	v, ok := os.LookupEnv(envPrefix + name)
	if !ok {
		return fallback, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%s%s: invalid integer %q: %w", envPrefix, name, v, err)
	}
	return n, nil
}

func getEnvDuration(name string, fallback time.Duration) (time.Duration, error) {
	v, ok := os.LookupEnv(envPrefix + name)
	if !ok {
		return fallback, nil
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		return 0, fmt.Errorf("%s%s: invalid duration %q (for example 25s): %w", envPrefix, name, v, err)
	}
	return d, nil
}

// parseOriginList splits raw on commas, trims whitespace around each
// entry, and drops empty entries. It returns nil for an empty raw, so a
// caller can distinguish "unset" from "set to one empty entry". An entry that
// is not scheme://host[:port] is an error: the same list becomes frame-ancestors.
func parseOriginList(raw string) ([]string, error) {
	if raw == "" {
		return nil, nil
	}
	var out []string
	for part := range strings.SplitSeq(raw, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		origin, err := validateOrigin(part)
		if err != nil {
			return nil, fmt.Errorf("%sWOPI_ALLOWED_ORIGINS: invalid origin %q: %w", envPrefix, part, err)
		}
		out = append(out, origin)
	}
	return out, nil
}

var originHostPattern = regexp.MustCompile(`^[A-Za-z0-9.-]+$`)

// validateOrigin checks raw and returns its canonical form: the scheme and the host in lower case, and no
// default port.
func validateOrigin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", errors.New("it is not a URL")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", errors.New("the scheme must be http or https")
	}
	if u.Hostname() == "" {
		return "", errors.New("the host is missing")
	}
	if host := u.Hostname(); !originHostPattern.MatchString(host) {
		if _, err := netip.ParseAddr(host); err != nil {
			return "", errors.New("the host has a character that a host name cannot have, for example a wildcard")
		}
	}
	if strings.HasSuffix(raw, "/") {
		return "", errors.New("it must not end with a \"/\"")
	}
	if !strings.EqualFold(raw, u.Scheme+"://"+u.Host) {
		return "", errors.New("it must have the form scheme://host[:port], with no user, path, query, or fragment")
	}
	if err := checkOriginPort(u); err != nil {
		return "", err
	}
	return pageheaders.Origin(u), nil
}

func checkOriginPort(u *url.URL) error {
	if strings.HasSuffix(u.Host, ":") {
		return errors.New("the port is empty: write a port from 1 to 65535, or no \":\"")
	}
	if u.Port() == "" {
		return nil
	}
	if port, err := strconv.Atoi(u.Port()); err != nil || port < 1 || port > 65535 {
		return errors.New("the port must be from 1 to 65535")
	}
	return nil
}

// parseExtensionList splits raw on commas and lowercases each entry. It
// trims whitespace and a leading dot, and it drops empty and duplicate
// entries.
func parseExtensionList(raw string) []string {
	var out []string
	seen := map[string]bool{}
	for part := range strings.SplitSeq(raw, ",") {
		part = strings.ToLower(strings.TrimPrefix(strings.TrimSpace(part), "."))
		if part != "" && !seen[part] {
			seen[part] = true
			out = append(out, part)
		}
	}
	return out
}

func randomSecret() (string, error) {
	buf := make([]byte, sessionSecretRandomBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}
