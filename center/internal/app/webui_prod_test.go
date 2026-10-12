//go:build !pwa_dev

package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// PWA plumbing the web console depends on:
//   - /manifest.webmanifest must come back with a JSON MIME (Go's mime table
//     does not know .webmanifest and would sniff it as text/plain),
//   - the SPA fallback entry must revalidate (a stale index.html references
//     deleted hashed assets after an upgrade),
//   - /sw.js must revalidate so the auto-update service worker can land.
func TestStaticHandlerPWAHeaders(t *testing.T) {
	h := makeStaticHandler()
	if h == nil {
		t.Fatal("makeStaticHandler() returned nil in a !pwa_dev build")
	}
	cases := []struct {
		path      string
		wantCT    string
		wantCache string
	}{
		{"/", "text/html", "no-cache"},
		{"/manifest.webmanifest", "application/manifest+json", "no-cache"},
		{"/sw.js", "text/javascript", "no-cache"},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(http.MethodGet, tc.path, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Errorf("GET %s: status %d, want 200", tc.path, rec.Code)
			continue
		}
		if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, tc.wantCT) {
			t.Errorf("GET %s: Content-Type %q, want prefix %q", tc.path, ct, tc.wantCT)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != tc.wantCache {
			t.Errorf("GET %s: Cache-Control %q, want %q", tc.path, cc, tc.wantCache)
		}
	}
}
