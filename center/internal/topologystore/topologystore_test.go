package topologystore

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestStoreRoundTrip(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "topology.json")
	s, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Flow()) != 0 || len(s.Versions()) != 0 {
		t.Fatal("fresh store should be empty")
	}

	flow := []byte(`{"layoutV":24,"nodes":[],"edges":[]}`)
	vers := []byte(`[{"id":"v1","label":"版本 1"}]`)
	s.SetFlow(flow)
	s.SetVersions(vers)

	re, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(re.Flow()) != string(flow) {
		t.Fatalf("flow round-trip = %s", re.Flow())
	}
	if string(re.Versions()) != string(vers) {
		t.Fatalf("versions round-trip = %s", re.Versions())
	}
}

func TestStoreClear(t *testing.T) {
	dir := t.TempDir()
	s, err := LoadFrom(filepath.Join(dir, "topology.json"))
	if err != nil {
		t.Fatal(err)
	}
	s.SetFlow([]byte(`{"x":1}`))
	s.SetFlow(nil)
	if len(s.Flow()) != 0 {
		t.Fatal("nil should clear flow")
	}
}

func TestHandlerGetPut(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	s, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	h := Handler(s)

	get := func() (int, string) {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/ui/topology/flow", nil))
		return rec.Code, rec.Body.String()
	}
	if code, body := get(); code != http.StatusNoContent || body != "" {
		t.Fatalf("empty GET = %d %q", code, body)
	}

	doc := `{"layoutV":24,"nodes":[{"id":"a"}]}`
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/ui/topology/flow", strings.NewReader(doc)))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d", rec.Code)
	}
	if code, body := get(); code != http.StatusOK || body != doc {
		t.Fatalf("GET after PUT = %d %q", code, body)
	}

	// versions slot
	vrec := httptest.NewRecorder()
	h.ServeHTTP(vrec, httptest.NewRequest(http.MethodGet, "/api/ui/topology/versions", nil))
	if vrec.Code != http.StatusNoContent {
		t.Fatalf("versions empty GET = %d", vrec.Code)
	}

	// method not allowed
	mrec := httptest.NewRecorder()
	h.ServeHTTP(mrec, httptest.NewRequest(http.MethodDelete, "/api/ui/topology/flow", nil))
	if mrec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("DELETE = %d", mrec.Code)
	}
}

func TestHandlerPersistsAcrossStores(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	s1, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	h1 := Handler(s1)
	rec := httptest.NewRecorder()
	h1.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/ui/topology/flow", strings.NewReader(`{"layoutV":24}`)))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d", rec.Code)
	}

	s2, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	var d map[string]json.RawMessage
	if err := json.Unmarshal(s2.Flow(), &d); err != nil {
		t.Fatal(err)
	}
	if string(d["layoutV"]) != "24" {
		t.Fatalf("layoutV = %s", d["layoutV"])
	}
}
// TestHandlerDefaultFlow：「设为默认拓扑」槽位（GET/PUT + 落盘往返）。
func TestHandlerDefaultFlow(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	s, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	h := Handler(s)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/ui/topology/default-flow", nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("empty GET = %d", rec.Code)
	}
	doc := `{"layoutV":78,"nodes":[{"id":"a"}],"edges":[]}`
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/ui/topology/default-flow", strings.NewReader(doc)))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d", rec.Code)
	}
	// 落盘往返：新 Store 从同一路径加载后仍能取到。
	s2, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(s2.DefaultFlow()); got != doc {
		t.Fatalf("DefaultFlow after reload = %q", got)
	}
	// 清空 = 回落内置默认图（改的是 handler 持有的 s，落盘后重载也为空）。
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/ui/topology/default-flow", strings.NewReader("")))
	if got := string(s.DefaultFlow()); got != "" {
		t.Fatalf("cleared DefaultFlow = %q", got)
	}
	s3, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(s3.DefaultFlow()); got != "" {
		t.Fatalf("cleared DefaultFlow on disk = %q", got)
	}
}
