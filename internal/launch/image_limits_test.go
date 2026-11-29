package launch_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/launch"
	"github.com/zeylos/blocknote-wopi/internal/wopiclient"
)

func launchFileConfig(t *testing.T, name string, opts ...launch.Option) map[string]any {
	t.Helper()
	client := newWOPIClient(t, func(w http.ResponseWriter, _ *http.Request) {
		body, _ := json.Marshal(wopiclient.FileInfo{BaseFileName: name, UserID: "u1", UserCanWrite: true})
		_, _ = w.Write(body)
	})
	h := launch.New(client, testSessions(t), testFS(), []string{"http://wopi.test"}, opts...)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, launchRequest("http://wopi.test/api/v1.0/wopi/files/f1", "tok", time.Now().Add(time.Hour)))
	if rec.Code != http.StatusOK {
		t.Fatalf("%s: status = %d, body: %s", name, rec.Code, rec.Body.String())
	}
	return extractConfig(t, rec.Body.String())
}

func TestLaunchConfigCarriesTheImageLimitsOfTheDocsEditor(t *testing.T) {
	cfg := launchFileConfig(t, "a.docs", launch.WithImageLimits(2048, 4000000))
	if cfg["maxImageBytes"] != float64(2048) || cfg["maxImagePixels"] != float64(4000000) {
		t.Errorf("docs config = %v, want the image limits 2048 and 4000000", cfg)
	}
}

func TestLaunchConfigHasNoImageLimitsForTheOtherEditors(t *testing.T) {
	for _, name := range []string{"a.md", "a.txt"} {
		cfg := launchFileConfig(t, name, launch.WithImageLimits(2048, 4000000))
		for _, key := range []string{"maxImageBytes", "maxImagePixels"} {
			if _, present := cfg[key]; present {
				t.Errorf("%s: %s is present for another editor", name, key)
			}
		}
	}
}
