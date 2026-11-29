package app_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zeylos/blocknote-wopi/internal/config"
)

func TestLaunchedDocsPageCarriesTheImageLimitsOfTheConfiguration(t *testing.T) {
	s := newStackWith(t, func(c *config.Config) {
		c.MaxImageBytes = 123456
		c.MaxImagePixels = 7654321
		c.MaxMediaBytes = 234567
	})
	rec := s.do(http.MethodGet, "/fakewopi/launch?user=alice&file="+docsFile, "", "")
	body := rec.Body.String()
	access := extractAttr(t, body, `name="access_token" value="`)
	actionURL, err := url.Parse(extractAttr(t, body, `action="`))
	if err != nil {
		t.Fatal(err)
	}
	ttl := strconv.FormatInt(time.Now().Add(time.Hour).UnixMilli(), 10)
	form := "access_token=" + access + "&access_token_ttl=" + ttl
	req := httptest.NewRequest(http.MethodPost, "/launch?WOPISrc="+url.QueryEscape(actionURL.Query().Get("WOPISrc")), strings.NewReader(form))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	page := httptest.NewRecorder()
	s.mux.ServeHTTP(page, req)
	if page.Code != http.StatusOK {
		t.Fatalf("POST /launch: status = %d, body: %s", page.Code, page.Body.String())
	}
	const open = `<script type="application/json" id="mw-config">`
	text := page.Body.String()
	start := strings.Index(text, open) + len(open)
	var cfg struct {
		Editor         string `json:"editor"`
		MaxImageBytes  int64  `json:"maxImageBytes"`
		MaxImagePixels int64  `json:"maxImagePixels"`
		MaxMediaBytes  int64  `json:"maxMediaBytes"`
		AssetBudget    int64  `json:"assetBudget"`
	}
	if err := json.Unmarshal([]byte(text[start:start+strings.Index(text[start:], "</script>")]), &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.Editor != "docs" || cfg.MaxImageBytes != 123456 || cfg.MaxImagePixels != 7654321 || cfg.MaxMediaBytes != 234567 || cfg.AssetBudget <= 0 {
		t.Errorf("page configuration = %+v, want the docs editor with 123456 bytes and 7654321 pixels", cfg)
	}
}
