package config

import (
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/docsfile"
)

// clearEnv unsets every config env var, so a test starts from a known state
// regardless of what the host shell exports. t.Setenv registers the
// restore for cleanup; the Unsetenv call after it clears the var for the
// test itself, since t.Setenv cannot set a variable to "absent".
func clearEnv(t *testing.T) {
	t.Helper()
	names := []string{
		"LISTEN_ADDR",
		"PUBLIC_URL",
		"SESSION_SECRET",
		"SESSION_SECRET_FILE",
		"PROOF_KEY_PATH",
		"MAX_DOCUMENT_BYTES",
		"MAX_IMAGE_BYTES",
		"MAX_IMAGE_PIXELS",
		"MAX_MEDIA_BYTES",
		"UPLOAD_SLOT_WAIT",
		"MAX_DOCS_BYTES",
		"SHUTDOWN_TIMEOUT",
		"RESTORE_SEED_TIMEOUT",
		"EXTENSIONS",
		"APP_NAME",
		"WOPI_ALLOWED_ORIGINS",
		"PEERS",
		"PEERS_FILE",
		"PEER_SELF",
		"DNS_PEERS",
		"FAKE_HOST",
	}
	for _, n := range names {
		key := envPrefix + n
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLoadDefaults(t *testing.T) {
	clearEnv(t)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}

	if cfg.ListenAddr != DefaultListenAddr {
		t.Errorf("ListenAddr = %q, want %q", cfg.ListenAddr, DefaultListenAddr)
	}
	if cfg.PublicURL != defaultPublicURL {
		t.Errorf("PublicURL = %q, want %q", cfg.PublicURL, defaultPublicURL)
	}
	if cfg.ProofKeyPath != defaultProofKeyPath {
		t.Errorf("ProofKeyPath = %q, want %q", cfg.ProofKeyPath, defaultProofKeyPath)
	}
	if cfg.MaxDocumentBytes != 50<<20 {
		t.Errorf("MaxDocumentBytes = %d, want 50 MiB", cfg.MaxDocumentBytes)
	}
	if cfg.MaxImagePixels != 50_000_000 {
		t.Errorf("MaxImagePixels = %d, want 50000000", cfg.MaxImagePixels)
	}
	if cfg.MaxImageBytes != 10<<20 || cfg.MaxDocsBytes != 100<<20 {
		t.Errorf("MaxImageBytes, MaxDocsBytes = %d, %d, want 10 MiB and 100 MiB", cfg.MaxImageBytes, cfg.MaxDocsBytes)
	}
	if cfg.AppName != "blocknote" {
		t.Errorf("AppName = %q, want %q", cfg.AppName, "blocknote")
	}
	if !reflect.DeepEqual(cfg.Extensions, []string{"md", "txt", "docs"}) {
		t.Errorf("Extensions = %v, want [md txt docs]", cfg.Extensions)
	}
	if cfg.SessionSecret == "" {
		t.Error("SessionSecret must not be empty when unset; Load must generate one")
	}
}

func TestLoadFakeHostListensOnLoopbackByDefault(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"FAKE_HOST", "1")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if cfg.ListenAddr != "127.0.0.1:8080" {
		t.Errorf("ListenAddr = %q, want %q in fake host mode", cfg.ListenAddr, "127.0.0.1:8080")
	}

	t.Setenv(envPrefix+"LISTEN_ADDR", "127.0.0.1:9191")
	cfg, err = Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if cfg.ListenAddr != "127.0.0.1:9191" {
		t.Errorf("ListenAddr = %q, want the explicit value", cfg.ListenAddr)
	}
}

func TestLoadWithoutFakeHostKeepsTheWildcardDefault(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"FAKE_HOST", "0")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if cfg.ListenAddr != DefaultListenAddr {
		t.Errorf("ListenAddr = %q, want %q", cfg.ListenAddr, DefaultListenAddr)
	}
}

func TestLoadOverrides(t *testing.T) {
	clearEnv(t)

	t.Setenv(envPrefix+"LISTEN_ADDR", "127.0.0.1:9090")
	t.Setenv(envPrefix+"PUBLIC_URL", "https://example.org")
	const fixedSecret = "a-fixed-secret-with-enough-entropy-bytes"
	t.Setenv(envPrefix+"SESSION_SECRET", fixedSecret)
	t.Setenv(envPrefix+"PROOF_KEY_PATH", "/etc/blocknote-wopi/proof-key.pem")
	t.Setenv(envPrefix+"MAX_DOCUMENT_BYTES", "2000")
	t.Setenv(envPrefix+"APP_NAME", "notes")
	t.Setenv(envPrefix+"EXTENSIONS", " MD, .txt,md,,")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}

	if cfg.ListenAddr != "127.0.0.1:9090" {
		t.Errorf("ListenAddr = %q, want %q", cfg.ListenAddr, "127.0.0.1:9090")
	}
	if cfg.PublicURL != "https://example.org" {
		t.Errorf("PublicURL = %q, want %q", cfg.PublicURL, "https://example.org")
	}
	if cfg.SessionSecret != fixedSecret {
		t.Errorf("SessionSecret = %q, want %q", cfg.SessionSecret, fixedSecret)
	}
	if cfg.ProofKeyPath != "/etc/blocknote-wopi/proof-key.pem" {
		t.Errorf("ProofKeyPath = %q, want %q", cfg.ProofKeyPath, "/etc/blocknote-wopi/proof-key.pem")
	}
	if cfg.MaxDocumentBytes != 2000 {
		t.Errorf("MaxDocumentBytes = %d, want 2000", cfg.MaxDocumentBytes)
	}
	if cfg.AppName != "notes" {
		t.Errorf("AppName = %q, want %q", cfg.AppName, "notes")
	}
	if !reflect.DeepEqual(cfg.Extensions, []string{"md", "txt"}) {
		t.Errorf("Extensions = %v, want [md txt]", cfg.Extensions)
	}
}

func TestLoadRejectsInvalidInteger(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"MAX_DOCUMENT_BYTES", "not-a-number")

	if _, err := Load(); err == nil {
		t.Error("Load() must return an error for a non-integer size limit")
	}
}

func TestLoadRejectsNonPositiveDocumentLimit(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"MAX_DOCUMENT_BYTES", "0")

	if _, err := Load(); err == nil {
		t.Error("Load() must reject a document limit that is not positive")
	}
}

func TestLoadRejectsEmptyExtensions(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"EXTENSIONS", " , ,")

	if _, err := Load(); err == nil {
		t.Error("Load() must reject an extension list with no entry")
	}
}

func TestLoadRejectsEmptyAppName(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"APP_NAME", " ")

	if _, err := Load(); err == nil {
		t.Error("Load() must reject an empty app name")
	}
}

func TestLoadRejectsInvalidExtensions(t *testing.T) {
	for _, raw := range []string{"m d", "a/b", "..md", "md.txt", "md-x", "mdé", strings.Repeat("a", 17), "md,a/b"} {
		t.Run(raw, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(envPrefix+"EXTENSIONS", raw)

			if _, err := Load(); err == nil {
				t.Errorf("Load() must reject the extension list %q", raw)
			}
		})
	}
}

func TestLoadRejectsExtensionWithoutEditor(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"EXTENSIONS", "md,pdf")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "no editor") {
		t.Errorf("Load() error = %v, want an error that names the missing editor", err)
	}
}

func TestLoadNormalisesExtensions(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"EXTENSIONS", " .MD, txt ,md, DOCS")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	want := []string{"md", "txt", "docs"}
	if !reflect.DeepEqual(cfg.Extensions, want) {
		t.Errorf("Extensions = %v, want %v", cfg.Extensions, want)
	}
}

func TestLoadRejectsInvalidAppName(t *testing.T) {
	for _, name := range []string{"my app", "a/b", "<b>", "a&b", "né", strings.Repeat("a", 65)} {
		t.Run(name, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(envPrefix+"APP_NAME", name)

			if _, err := Load(); err == nil {
				t.Errorf("Load() must reject the app name %q", name)
			}
		})
	}
}

func TestLoadAcceptsValidAppName(t *testing.T) {
	for _, name := range []string{"blocknote", "Blocknote_1.2-x", strings.Repeat("a", 64)} {
		t.Run(name, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(envPrefix+"APP_NAME", name)

			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load() error = %v", err)
			}
			if cfg.AppName != name {
				t.Errorf("AppName = %q, want %q", cfg.AppName, name)
			}
		})
	}
}

func TestLoadRejectsRelativePublicURL(t *testing.T) {
	for _, value := range []string{"/not-absolute", "//example.org", "https://", "mailto:a@example.org"} {
		t.Run(value, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(envPrefix+"PUBLIC_URL", value)

			if _, err := Load(); err == nil {
				t.Error("Load() must reject a PUBLIC_URL that is not absolute")
			}
		})
	}
}

func TestLoadStripsTrailingSlashFromPublicURL(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"PUBLIC_URL", "https://example.org/")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if cfg.PublicURL != "https://example.org" {
		t.Errorf("PublicURL = %q, want %q", cfg.PublicURL, "https://example.org")
	}
}

func TestLoadRejectsShortSessionSecret(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"SESSION_SECRET", "a-secret-of-thirty-one-bytes-xyz")
	if _, err := Load(); err != nil {
		t.Fatalf("Load() must accept a SESSION_SECRET of 32 bytes: %v", err)
	}

	t.Setenv(envPrefix+"SESSION_SECRET", "a-secret-of-thirty-one-bytes-xy")
	if _, err := Load(); err == nil {
		t.Error("Load() must reject a SESSION_SECRET under 32 bytes")
	}
}

func TestLoadRejectsPlaceholderSessionSecrets(t *testing.T) {
	tests := map[string]string{
		"old example value":     "change-me-change-me-change-me-change-me",
		"repeated change-me":    "change-me-change-me-change-me-change-me-change-me-change-me",
		"upper case and spaces": "CHANGE ME CHANGE ME CHANGE ME CHANGE ME",
		"repeated changeme":     strings.Repeat("changeme", 5),
		"underscores":           strings.Repeat("change_me_", 4),
		"repeated secret":       strings.Repeat("secret", 6),
		"repeated password":     strings.Repeat("password", 5),
		"one letter repeated":   strings.Repeat("a", 40),
		"one digit repeated":    strings.Repeat("0", 32),
		"one symbol repeated":   strings.Repeat("-", 32),
		"one rune repeated":     strings.Repeat("é", 20),
		"repeated your secret":  strings.Repeat("your-secret-here-", 3),
	}
	for name, secret := range tests {
		t.Run(name, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(envPrefix+"SESSION_SECRET", secret)
			_, err := Load()
			if err == nil {
				t.Fatalf("Load() accepted the secret %q", secret)
			}
			if !strings.Contains(err.Error(), "openssl rand -hex 32") {
				t.Errorf("error = %q, want the generation command", err.Error())
			}
		})
	}
}

func TestLoadRejectsPlaceholderSessionSecretFromFile(t *testing.T) {
	clearEnv(t)
	path := filepath.Join(t.TempDir(), "session-secret")
	if err := os.WriteFile(path, []byte("change-me-change-me-change-me-change-me\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envPrefix+"SESSION_SECRET_FILE", path)
	if _, err := Load(); err == nil {
		t.Fatal("Load() accepted a placeholder secret from a file")
	}
}

func TestLoadAcceptsRealSessionSecrets(t *testing.T) {
	for _, secret := range []string{
		"a-fixed-secret-with-enough-entropy-bytes",
		"test-session-secret-0123456789abcdef-0123456789abcdef",
		"3f9a1c0e7b5d42a8913c6e0f2b7d8a41c5e9f03b6a2d1478e0c3b5a79f1d2e64",
		"change-me-change-me-change-me-change-me-x",
	} {
		clearEnv(t)
		t.Setenv(envPrefix+"SESSION_SECRET", secret)
		if _, err := Load(); err != nil {
			t.Errorf("Load() refused the secret %q: %v", secret, err)
		}
	}
}

func TestLoadReadsSessionSecretFromFile(t *testing.T) {
	clearEnv(t)
	const secret = "a-fixed-secret-with-enough-entropy-bytes"
	path := filepath.Join(t.TempDir(), "session-secret")
	if err := os.WriteFile(path, []byte(" \t"+secret+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envPrefix+"SESSION_SECRET_FILE", path)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if cfg.SessionSecret != secret {
		t.Errorf("SessionSecret = %q, want %q", cfg.SessionSecret, secret)
	}
}

func TestLoadRejectsSessionSecretAndFileTogether(t *testing.T) {
	clearEnv(t)
	path := filepath.Join(t.TempDir(), "session-secret")
	if err := os.WriteFile(path, []byte("a-fixed-secret-with-enough-entropy-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envPrefix+"SESSION_SECRET", "a-fixed-secret-with-enough-entropy-bytes")
	t.Setenv(envPrefix+"SESSION_SECRET_FILE", path)

	if _, err := Load(); err == nil {
		t.Error("Load() must reject SESSION_SECRET and SESSION_SECRET_FILE set together")
	}
}

func TestLoadRejectsEmptySessionSecretFile(t *testing.T) {
	clearEnv(t)
	path := filepath.Join(t.TempDir(), "session-secret")
	if err := os.WriteFile(path, []byte(" \n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envPrefix+"SESSION_SECRET_FILE", path)

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "holds no secret") {
		t.Errorf("Load() error = %v, want an error that says the file holds no secret", err)
	}
}

func TestLoadRejectsMissingSessionSecretFile(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"SESSION_SECRET_FILE", filepath.Join(t.TempDir(), "does-not-exist"))

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "read") {
		t.Errorf("Load() error = %v, want a read error for the missing file", err)
	}
}

func TestLoadRejectsShortSessionSecretFromFile(t *testing.T) {
	clearEnv(t)
	path := filepath.Join(t.TempDir(), "session-secret")
	if err := os.WriteFile(path, []byte("too-short"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envPrefix+"SESSION_SECRET_FILE", path)

	_, err := Load()
	if err == nil {
		t.Fatal("Load() must reject a SESSION_SECRET_FILE whose content is under 32 bytes")
	}
	if !strings.Contains(err.Error(), "SESSION_SECRET_FILE") {
		t.Errorf("error = %q, want it to mention SESSION_SECRET_FILE", err.Error())
	}
}

func TestLoadParsesAllowedOrigins(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"WOPI_ALLOWED_ORIGINS", " http://localhost:8000 , https://drive.example.org ,, ")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}

	want := []string{"http://localhost:8000", "https://drive.example.org"}
	if !reflect.DeepEqual(cfg.AllowedWOPIOrigins, want) {
		t.Errorf("AllowedWOPIOrigins = %v, want %v", cfg.AllowedWOPIOrigins, want)
	}
}

func TestLoadAcceptsOriginForms(t *testing.T) {
	for _, origin := range []string{"https://drive.example.org", "http://localhost:8071", "http://127.0.0.1:3000", "http://[::1]:3000", "HTTPS://Drive.Example.org"} {
		t.Run(origin, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(envPrefix+"WOPI_ALLOWED_ORIGINS", origin)
			if _, err := Load(); err != nil {
				t.Fatalf("Load() returned an error: %v", err)
			}
		})
	}
}

func TestLoadRejectsInvalidOrigin(t *testing.T) {
	for _, origin := range []string{
		"*", "https://*.example.org", "https://drive.example.org;script-src *", "https://drive.example.org/",
		"https://drive.example.org/path", "https://drive.example.org?x=1", "https://drive.example.org#frag",
		"https://user@drive.example.org", "ftp://drive.example.org", "drive.example.org", "https://", "https://a b",
		"https://drive.example.org:port", "'none'", "https://drive.example.org:", "https://drive.example.org:0",
		"https://drive.example.org:65536", "https://drive.example.org:99999", "http://localhost:",
	} {
		t.Run(origin, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(envPrefix+"WOPI_ALLOWED_ORIGINS", "https://ok.example.org,"+origin)
			_, err := Load()
			if err == nil {
				t.Fatal("Load() must reject the origin")
			}
			if !strings.Contains(err.Error(), "WOPI_ALLOWED_ORIGINS") || !strings.Contains(err.Error(), origin) {
				t.Errorf("error = %q, want it to name the variable and the entry", err.Error())
			}
		})
	}
}

func TestLoadNormalisesOrigins(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"WOPI_ALLOWED_ORIGINS",
		"https://drive.example.org:443,HTTP://Localhost:80,HTTPS://Drive.Example.org:8443,http://[::1]:3000,https://a.example.org:65535,https://b.example.org:0443,http://c.example.org:0080,https://d.example.org:08443")
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	want := []string{
		"https://drive.example.org", "http://localhost", "https://drive.example.org:8443", "http://[::1]:3000", "https://a.example.org:65535",
		"https://b.example.org", "http://c.example.org", "https://d.example.org:8443",
	}
	if !reflect.DeepEqual(cfg.AllowedWOPIOrigins, want) {
		t.Errorf("AllowedWOPIOrigins = %v, want %v", cfg.AllowedWOPIOrigins, want)
	}
}

func TestLoadNamesTheProblemOfAnInvalidOrigin(t *testing.T) {
	for origin, want := range map[string]string{
		"https://drive.example.org/":      `"/"`,
		"https://drive.example.org:":      "port is empty",
		"https://drive.example.org:0":     "from 1 to 65535",
		"https://drive.example.org:65536": "from 1 to 65535",
	} {
		t.Run(origin, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(envPrefix+"WOPI_ALLOWED_ORIGINS", origin)
			_, err := Load()
			if err == nil || !strings.Contains(err.Error(), want) {
				t.Fatalf("Load() error = %v, want text %q", err, want)
			}
		})
	}
}

func TestLoadDefaultsToNoAllowedOrigins(t *testing.T) {
	clearEnv(t)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if len(cfg.AllowedWOPIOrigins) != 0 {
		t.Errorf("AllowedWOPIOrigins = %v, want empty", cfg.AllowedWOPIOrigins)
	}
}

func TestLoadDefaultsToPeersDisabled(t *testing.T) {
	clearEnv(t)

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if cfg.DNSPeers != "" || cfg.Peers != "" || cfg.PeersFile != "" || cfg.PeerSelf != "" {
		t.Errorf("peer settings = %q %q %q %q, want all empty", cfg.DNSPeers, cfg.Peers, cfg.PeersFile, cfg.PeerSelf)
	}
}

func writeConfigPeersFile(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "peers")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestLoadAcceptsEachPeerSource(t *testing.T) {
	file := writeConfigPeersFile(t, "# peers\nhttp://10.0.0.2:8080\n\n")
	tests := []struct {
		name     string
		env      map[string]string
		wantSelf string
	}{
		{"dns", map[string]string{"DNS_PEERS": "svc.local:8080", "PEER_SELF": "http://a/"}, "http://a"},
		{"static", map[string]string{"PEERS": " http://10.0.0.1:8080 , http://10.0.0.2:8080/ ", "PEER_SELF": "http://10.0.0.2:8080"}, "http://10.0.0.2:8080"},
		{"static in another letter case", map[string]string{"PEERS": "http://Replica-A:80,http://replica-b:8080", "PEER_SELF": "HTTP://REPLICA-A"}, "http://replica-a"},
		{"file with self missing", map[string]string{"PEERS_FILE": file, "PEER_SELF": "http://10.0.0.9:8080"}, "http://10.0.0.9:8080"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			clearEnv(t)
			for k, v := range tt.env {
				t.Setenv(envPrefix+k, v)
			}
			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load() error = %v", err)
			}
			if cfg.PeerSelf != tt.wantSelf {
				t.Errorf("PeerSelf = %q, want %q", cfg.PeerSelf, tt.wantSelf)
			}
		})
	}
}

func TestLoadRejectsBadPeerSettings(t *testing.T) {
	good := writeConfigPeersFile(t, "http://10.0.0.1:8080\n")
	bad := writeConfigPeersFile(t, "http://10.0.0.1:8080\nftp://x\n")
	empty := writeConfigPeersFile(t, "# no entry\n\n")
	tests := []struct {
		name string
		env  map[string]string
	}{
		{"dns without self", map[string]string{"DNS_PEERS": "svc.local:8080"}},
		{"static without self", map[string]string{"PEERS": "http://10.0.0.1:8080"}},
		{"file without self", map[string]string{"PEERS_FILE": good}},
		{"self without a source", map[string]string{"PEER_SELF": "http://10.0.0.1:8080"}},
		{"invalid self", map[string]string{"PEERS": "http://10.0.0.1:8080", "PEER_SELF": "10.0.0.1"}},
		{"two sources", map[string]string{"DNS_PEERS": "svc.local:8080", "PEERS": "http://10.0.0.1:8080", "PEER_SELF": "http://10.0.0.1:8080"}},
		{"static and file", map[string]string{"PEERS": "http://10.0.0.1:8080", "PEERS_FILE": good, "PEER_SELF": "http://10.0.0.1:8080"}},
		{"dns and file", map[string]string{"DNS_PEERS": "svc.local:8080", "PEERS_FILE": good, "PEER_SELF": "http://10.0.0.1:8080"}},
		{"empty item", map[string]string{"PEERS": "http://10.0.0.1:8080,,http://10.0.0.2:8080", "PEER_SELF": "http://10.0.0.1:8080"}},
		{"trailing comma", map[string]string{"PEERS": "http://10.0.0.1:8080,", "PEER_SELF": "http://10.0.0.1:8080"}},
		{"blank list", map[string]string{"PEERS": "  ", "PEER_SELF": "http://10.0.0.1:8080"}},
		{"duplicate after normalisation", map[string]string{"PEERS": "http://10.0.0.1:8080,http://10.0.0.1:8080/", "PEER_SELF": "http://10.0.0.1:8080"}},
		{"invalid url", map[string]string{"PEERS": "http://10.0.0.1:8080,10.0.0.2:8080", "PEER_SELF": "http://10.0.0.1:8080"}},
		{"url with a path", map[string]string{"PEERS": "http://10.0.0.1:8080/x", "PEER_SELF": "http://10.0.0.1:8080"}},
		{"self not listed", map[string]string{"PEERS": "http://10.0.0.1:8080,http://10.0.0.2:8080", "PEER_SELF": "http://10.0.0.3:8080"}},
		{"missing file", map[string]string{"PEERS_FILE": filepath.Join(t.TempDir(), "none"), "PEER_SELF": "http://10.0.0.1:8080"}},
		{"empty file", map[string]string{"PEERS_FILE": empty, "PEER_SELF": "http://10.0.0.1:8080"}},
		{"https self", map[string]string{"PEERS": "http://10.0.0.1:8080", "PEER_SELF": "https://10.0.0.1:8080"}},
		{"https entry", map[string]string{"PEERS": "https://10.0.0.1:8080", "PEER_SELF": "http://10.0.0.1:8080"}},
		{"empty host", map[string]string{"PEERS": "http://:8080", "PEER_SELF": "http://10.0.0.1:8080"}},
		{"port out of range", map[string]string{"PEERS": "http://10.0.0.1:70000", "PEER_SELF": "http://10.0.0.1:8080"}},
		{"file with a bad line", map[string]string{"PEERS_FILE": bad, "PEER_SELF": "http://10.0.0.1:8080"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			clearEnv(t)
			for k, v := range tt.env {
				t.Setenv(envPrefix+k, v)
			}
			if _, err := Load(); err == nil {
				t.Error("Load() accepted the settings")
			}
		})
	}
}

func TestLoadIgnoresTheRemovedDNSSelf(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"DNS_SELF", "http://a")
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() with DNS_SELF alone error = %v", err)
	}
	if cfg.PeerSelf != "" {
		t.Errorf("PeerSelf = %q, want empty", cfg.PeerSelf)
	}

	t.Setenv(envPrefix+"DNS_PEERS", "svc.local:8080")
	if _, err := Load(); err == nil {
		t.Error("Load() took DNS_SELF as PEER_SELF")
	}
}

func TestLoadDocsLimits(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"MAX_IMAGE_BYTES", "123")
	t.Setenv(envPrefix+"MAX_DOCS_BYTES", "456789")
	t.Setenv(envPrefix+"MAX_DOCUMENT_BYTES", "400000")
	t.Setenv(envPrefix+"MAX_IMAGE_PIXELS", "777")
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if cfg.MaxImagePixels != 777 {
		t.Errorf("MaxImagePixels = %d, want 777", cfg.MaxImagePixels)
	}
	if cfg.MaxImageBytes != 123 || cfg.MaxDocsBytes != 456789 {
		t.Errorf("MaxImageBytes, MaxDocsBytes = %d, %d, want 123 and 456789", cfg.MaxImageBytes, cfg.MaxDocsBytes)
	}
}

func TestLoadRejectsBadDocsLimits(t *testing.T) {
	for _, name := range []string{"MAX_IMAGE_BYTES", "MAX_IMAGE_PIXELS", "MAX_DOCS_BYTES"} {
		for _, value := range []string{"0", "-5", "ten"} {
			t.Run(name+"="+value, func(t *testing.T) {
				clearEnv(t)
				t.Setenv(envPrefix+name, value)
				if _, err := Load(); err == nil || !strings.Contains(err.Error(), name) {
					t.Fatalf("Load() error = %v, want an error that names %s", err, name)
				}
			})
		}
	}
}

func TestLoadRejectsInconsistentDocsLimits(t *testing.T) {
	for name, tc := range map[string]struct {
		env  map[string]string
		want string
	}{
		"image above docs": {map[string]string{"MAX_IMAGE_BYTES": "20971520", "MAX_DOCS_BYTES": "10485760", "MAX_DOCUMENT_BYTES": "1048576"}, "MAX_IMAGE_BYTES must not be above"},
		"docs above 2 GiB": {map[string]string{"MAX_DOCS_BYTES": "2147483649"}, "MAX_DOCS_BYTES must not be above"},
		"document at docs": {map[string]string{"EXTENSIONS": "md,docs", "MAX_DOCUMENT_BYTES": "104857600"}, "MAX_DOCUMENT_BYTES must be below"},
	} {
		t.Run(name, func(t *testing.T) {
			clearEnv(t)
			for k, v := range tc.env {
				t.Setenv(envPrefix+k, v)
			}
			if _, err := Load(); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("Load() error = %v, want an error that contains %q", err, tc.want)
			}
		})
	}
}

func TestLoadMdOnlySetupKeepsALargeDocumentLimit(t *testing.T) {
	clearEnv(t)
	t.Setenv(envPrefix+"EXTENSIONS", "md,txt")
	t.Setenv(envPrefix+"MAX_DOCUMENT_BYTES", "524288000")
	if _, err := Load(); err != nil {
		t.Fatalf("Load() of an md-only setup returned an error: %v", err)
	}
}

func TestLoadShutdownTimeout(t *testing.T) {
	clearEnv(t)
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if cfg.ShutdownTimeout != 150*time.Second {
		t.Errorf("ShutdownTimeout = %v, want 150s", cfg.ShutdownTimeout)
	}

	t.Setenv(envPrefix+"SHUTDOWN_TIMEOUT", "40s")
	cfg, err = Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if cfg.ShutdownTimeout != 40*time.Second {
		t.Errorf("ShutdownTimeout = %v, want 40s", cfg.ShutdownTimeout)
	}
}

func TestLoadRestoreWindow(t *testing.T) {
	clearEnv(t)
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if cfg.RestoreWindow != 5*time.Second {
		t.Errorf("RestoreWindow = %v, want 5s", cfg.RestoreWindow)
	}
	for value, want := range map[string]time.Duration{"0": 0, "0s": 0, "40s": 40 * time.Second} {
		t.Setenv(envPrefix+"RESTORE_WINDOW", value)
		cfg, err = Load()
		if err != nil {
			t.Fatalf("Load() with %q returned an error: %v", value, err)
		}
		if cfg.RestoreWindow != want {
			t.Errorf("RestoreWindow with %q = %v, want %v", value, cfg.RestoreWindow, want)
		}
	}
}

func TestLoadRejectsABadRestoreWindow(t *testing.T) {
	for _, value := range []string{"-5s", "ten"} {
		t.Run(value, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(envPrefix+"RESTORE_WINDOW", value)
			if _, err := Load(); err == nil || !strings.Contains(err.Error(), "RESTORE_WINDOW") {
				t.Fatalf("Load() error = %v, want an error that names RESTORE_WINDOW", err)
			}
		})
	}
}

func TestLoadRestoreSeedTimeout(t *testing.T) {
	clearEnv(t)
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() returned an error: %v", err)
	}
	if cfg.RestoreSeedTimeout != 10*time.Second {
		t.Errorf("RestoreSeedTimeout = %v, want 10s", cfg.RestoreSeedTimeout)
	}
	t.Setenv(envPrefix+"RESTORE_SEED_TIMEOUT", "40s")
	if cfg, err = Load(); err != nil || cfg.RestoreSeedTimeout != 40*time.Second {
		t.Errorf("RestoreSeedTimeout with 40s = %v, error %v, want 40s", cfg.RestoreSeedTimeout, err)
	}
}

func TestLoadRejectsABadRestoreSeedTimeout(t *testing.T) {
	for _, value := range []string{"0", "0s", "-5s", "ten"} {
		t.Run(value, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(envPrefix+"RESTORE_SEED_TIMEOUT", value)
			if _, err := Load(); err == nil || !strings.Contains(err.Error(), "RESTORE_SEED_TIMEOUT") {
				t.Fatalf("Load() error = %v, want an error that names RESTORE_SEED_TIMEOUT", err)
			}
		})
	}
}

func TestLoadRejectsABadShutdownTimeout(t *testing.T) {
	for _, value := range []string{"0s", "-5s", "ten", "25"} {
		t.Run(value, func(t *testing.T) {
			clearEnv(t)
			t.Setenv(envPrefix+"SHUTDOWN_TIMEOUT", value)
			if _, err := Load(); err == nil || !strings.Contains(err.Error(), "SHUTDOWN_TIMEOUT") {
				t.Fatalf("Load() error = %v, want an error that names SHUTDOWN_TIMEOUT", err)
			}
		})
	}
}

func TestLoadMaxMediaBytes(t *testing.T) {
	const mib = 1 << 20
	cases := []struct {
		name    string
		env     map[string]string
		want    int64
		wantErr bool
	}{
		{"default", nil, 50 * mib, false},
		{"default lowered to a small host file", map[string]string{"MAX_DOCS_BYTES": "31457280", "MAX_DOCUMENT_BYTES": "10485760"}, 26 * mib, false},
		{"default with an image limit equal to the host file limit", map[string]string{"MAX_IMAGE_BYTES": "20971520", "MAX_DOCS_BYTES": "20971520", "MAX_DOCUMENT_BYTES": "1048576"}, 16 * mib, false},
		{"default with a small host file", map[string]string{"MAX_IMAGE_BYTES": "524288", "MAX_DOCS_BYTES": "1048576", "MAX_DOCUMENT_BYTES": "262144"}, 768 * 1024, false},
		{"default raised to a large image limit", map[string]string{"MAX_IMAGE_BYTES": "62914560", "MAX_DOCS_BYTES": "209715200"}, 60 * mib, false},
		{"set", map[string]string{"MAX_MEDIA_BYTES": "20971520"}, 20 * mib, false},
		{"set to the asset budget", map[string]string{"MAX_MEDIA_BYTES": "100663296", "MAX_DOCUMENT_BYTES": "10485760"}, 96 * mib, false},
		{"set above the asset budget", map[string]string{"MAX_MEDIA_BYTES": "100663297"}, 0, true},
		{"set to the host file limit", map[string]string{"MAX_MEDIA_BYTES": "104857600"}, 0, true},
		{"set with an image limit above the asset budget", map[string]string{"MAX_IMAGE_BYTES": "20971520", "MAX_DOCS_BYTES": "20971520", "MAX_MEDIA_BYTES": "16777216", "MAX_DOCUMENT_BYTES": "1048576"}, 16 * mib, false},
		{"set below the image limit", map[string]string{"MAX_MEDIA_BYTES": "1048576"}, 0, true},
		{"set to zero", map[string]string{"MAX_MEDIA_BYTES": "0"}, 0, true},
		{"set to text", map[string]string{"MAX_MEDIA_BYTES": "big"}, 0, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clearEnv(t)
			for k, v := range tc.env {
				t.Setenv(envPrefix+k, v)
			}
			cfg, err := Load()
			if tc.wantErr {
				if err == nil {
					t.Fatalf("Load() = %d, want an error", cfg.MaxMediaBytes)
				}
				return
			}
			if err != nil {
				t.Fatalf("Load() returned an error: %v", err)
			}
			if cfg.MaxMediaBytes != tc.want {
				t.Errorf("MaxMediaBytes = %d, want %d", cfg.MaxMediaBytes, tc.want)
			}
		})
	}
}

func TestLoadWithoutMediaVariableAcceptsEachSizeCombination(t *testing.T) {
	sizes := []int64{1 << 10, 1 << 20, 3 << 20, 4 << 20, 5 << 20, 10 << 20, 16 << 20, 50 << 20, 100 << 20, 200 << 20}
	for _, docs := range sizes {
		for _, image := range sizes {
			if image > docs {
				continue
			}
			clearEnv(t)
			t.Setenv(envPrefix+"MAX_DOCS_BYTES", strconv.FormatInt(docs, 10))
			t.Setenv(envPrefix+"MAX_IMAGE_BYTES", strconv.FormatInt(image, 10))
			t.Setenv(envPrefix+"MAX_DOCUMENT_BYTES", "1")
			cfg, err := Load()
			if err != nil {
				t.Fatalf("docs %d, image %d: Load() returned an error: %v", docs, image, err)
			}
			if budget := docsfile.AssetBudgetOf(docs); cfg.MaxMediaBytes > budget || cfg.MaxMediaBytes < min(image, budget) {
				t.Errorf("docs %d, image %d: MaxMediaBytes = %d, want between %d and %d", docs, image, cfg.MaxMediaBytes, min(image, budget), budget)
			}
		}
	}
}

func TestLoadMediaLimitBelowTheBudgetNamesTheBudget(t *testing.T) {
	clearEnv(t)
	for k, v := range map[string]string{"MAX_IMAGE_BYTES": "20971520", "MAX_DOCS_BYTES": "20971520", "MAX_DOCUMENT_BYTES": "1048576", "MAX_MEDIA_BYTES": "15728640"} {
		t.Setenv(envPrefix+k, v)
	}
	_, err := Load()
	if err == nil {
		t.Fatal("Load() returned no error")
	}
	if want := "MAX_MEDIA_BYTES must equal the asset budget (16777216 bytes"; !strings.Contains(err.Error(), want) {
		t.Errorf("error = %q, want it to contain %q", err, want)
	}
}

func TestLoadUploadSlotWait(t *testing.T) {
	clearEnv(t)
	cfg, err := Load()
	if err != nil || cfg.UploadSlotWait != 45*time.Second {
		t.Fatalf("default = %v, error %v, want 45s", cfg.UploadSlotWait, err)
	}
	t.Setenv(envPrefix+"UPLOAD_SLOT_WAIT", "2m")
	if cfg, err = Load(); err != nil || cfg.UploadSlotWait != 2*time.Minute {
		t.Errorf("with 2m = %v, error %v, want 2m", cfg.UploadSlotWait, err)
	}
	for _, bad := range []string{"0s", "-5s", "soon"} {
		t.Setenv(envPrefix+"UPLOAD_SLOT_WAIT", bad)
		if _, err = Load(); err == nil {
			t.Errorf("UPLOAD_SLOT_WAIT=%q gave no error", bad)
		}
	}
}
