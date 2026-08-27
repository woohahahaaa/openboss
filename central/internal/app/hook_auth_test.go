package app

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// hookGateHandler mirrors the auth gate of the inline /api/bridge/hook
// handler in runServer, so the gate itself is exercisable via httptest.
func hookGateHandler(authToken string) http.HandlerFunc {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !requireAuthToken(r, authToken) {
			writeJSONError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		w.WriteHeader(http.StatusOK)
	})
}

func post(t *testing.T, url string, headers map[string]string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, url, strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, string(body)
}

// TestBridgeHookAuth_rejectsMissingHeader pins that a hook without any auth
// header is refused with 401 and the canonical {ok:false,message} body.
func TestBridgeHookAuth_rejectsMissingHeader(t *testing.T) {
	// Given: a gate with a configured token.
	srv := httptest.NewServer(hookGateHandler("s3cret"))
	defer srv.Close()

	// When: a hook arrives with no auth header.
	status, body := post(t, srv.URL, nil)

	// Then: 401 with the canonical body.
	if status != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", status)
	}
	var resp struct {
		OK      bool   `json:"ok"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.OK || resp.Message != "unauthorized" {
		t.Fatalf("body = %q, want {ok:false,message:unauthorized}", body)
	}
}

// TestBridgeHookAuth_rejectsWrongBearer pins that a wrong Bearer token is
// refused with 401.
func TestBridgeHookAuth_rejectsWrongBearer(t *testing.T) {
	// Given: a gate with a configured token.
	srv := httptest.NewServer(hookGateHandler("s3cret"))
	defer srv.Close()

	// When: a hook arrives with a wrong Bearer token.
	status, _ := post(t, srv.URL, map[string]string{"Authorization": "Bearer wrong"})

	// Then: 401.
	if status != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", status)
	}
}

// TestBridgeHookAuth_rejectsWrongXOpenBossToken pins that a wrong
// X-OpenBoss-Token value is refused with 401.
func TestBridgeHookAuth_rejectsWrongXOpenBossToken(t *testing.T) {
	// Given: a gate with a configured token.
	srv := httptest.NewServer(hookGateHandler("s3cret"))
	defer srv.Close()

	// When: a hook arrives with a wrong X-OpenBoss-Token.
	status, _ := post(t, srv.URL, map[string]string{"X-OpenBoss-Token": "wrong"})

	// Then: 401.
	if status != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", status)
	}
}

// TestBridgeHookAuth_acceptsBearer pins that the correct Bearer token passes.
func TestBridgeHookAuth_acceptsBearer(t *testing.T) {
	// Given: a gate with a configured token.
	srv := httptest.NewServer(hookGateHandler("s3cret"))
	defer srv.Close()

	// When: a hook arrives with the correct Bearer token.
	status, _ := post(t, srv.URL, map[string]string{"Authorization": "Bearer s3cret"})

	// Then: it passes.
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200", status)
	}
}

// TestBridgeHookAuth_acceptsXOpenBossToken pins the X-OpenBoss-Token fallback
// header also passes.
func TestBridgeHookAuth_acceptsXOpenBossToken(t *testing.T) {
	// Given: a gate with a configured token.
	srv := httptest.NewServer(hookGateHandler("s3cret"))
	defer srv.Close()

	// When: a hook arrives with the correct X-OpenBoss-Token.
	status, _ := post(t, srv.URL, map[string]string{"X-OpenBoss-Token": "s3cret"})

	// Then: it passes.
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200", status)
	}
}

// TestBridgeHookAuth_bearerPreferredOverFallback pins that Authorization
// wins when both headers are present, so a stale X-OpenBoss-Token cannot
// bypass a wrong (or missing) Bearer.
func TestBridgeHookAuth_bearerPreferredOverFallback(t *testing.T) {
	// Given: a gate with a configured token.
	srv := httptest.NewServer(hookGateHandler("s3cret"))
	defer srv.Close()

	// When: Bearer is wrong but the fallback header is correct.
	status, _ := post(t, srv.URL, map[string]string{
		"Authorization":    "Bearer wrong",
		"X-OpenBoss-Token": "s3cret",
	})

	// Then: the request is refused — Bearer is authoritative.
	if status != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 (Bearer preferred)", status)
	}
}

// TestBridgeHookAuth_acceptsEverythingWhenUnconfigured pins the legacy
// contract: an empty expected token disables the gate entirely.
func TestBridgeHookAuth_acceptsEverythingWhenUnconfigured(t *testing.T) {
	// Given: an unconfigured gate (empty token).
	srv := httptest.NewServer(hookGateHandler(""))
	defer srv.Close()

	// When: a hook arrives without any token.
	status, _ := post(t, srv.URL, nil)

	// Then: it passes unchanged.
	if status != http.StatusOK {
		t.Fatalf("status = %d, want 200", status)
	}
}
