package topologystore

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/topology"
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

// TestBuiltinDefaultFlowIsUsable 断言内嵌出厂画布存在且可解析——全新安装靠它
// 在用户打开拓扑页之前就建表行（画布是 Session Sheet 唯一的建行方）。
func TestBuiltinDefaultFlowIsUsable(t *testing.T) {
	var doc struct {
		LayoutV int `json:"layoutV"`
		Nodes   []struct {
			ID   string `json:"id"`
			Type string `json:"type"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("builtin default flow is not valid JSON: %v", err)
	}
	if doc.LayoutV <= 0 || len(doc.Nodes) == 0 {
		t.Fatalf("builtin default flow looks empty: layoutV=%d nodes=%d", doc.LayoutV, len(doc.Nodes))
	}
	functions := 0
	for _, n := range doc.Nodes {
		if n.Type == "function" && n.ID != "" {
			functions++
		}
	}
	if functions == 0 {
		t.Fatal("builtin default flow has no function nodes")
	}
}

// TestBuiltinDefaultFlowNodesExist 钉住出厂画布与扫描节点的同步：画布里每个
// 函数节点（去掉 #n 实例后缀）都必须能在当前扫描结果里找到，否则安装版画布
// 一执行就报「节点已废弃」。改默认图（layout.ts + 资产重新生成）时这条测试
// 会先拦下来。
func TestBuiltinDefaultFlowNodesExist(t *testing.T) {
	res, err := topology.Scan("", "")
	if err != nil {
		t.Fatalf("embedded scan: %v", err)
	}
	known := make(map[string]bool, len(res.Nodes))
	for _, n := range res.Nodes {
		known[n.ID] = true
	}
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Type string `json:"type"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(BuiltinDefaultFlow(), &doc); err != nil {
		t.Fatalf("builtin default flow: %v", err)
	}
	instanceSuffix := regexp.MustCompile(`#\d+$`)
	for _, n := range doc.Nodes {
		if n.Type != "function" {
			continue
		}
		base := instanceSuffix.ReplaceAllString(n.ID, "")
		if !known[base] {
			t.Errorf("builtin flow references unknown node %q", n.ID)
		}
	}
}

// TestEffectiveFlowFallbacks 断言引擎取画布的优先级：已存画布 > 用户默认拓扑
// > 出厂内嵌画布。
func TestEffectiveFlowFallbacks(t *testing.T) {
	s, err := LoadFrom(filepath.Join(t.TempDir(), "topology.json"))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(s.EffectiveFlow()); got != string(BuiltinDefaultFlow()) {
		t.Fatal("fresh store should fall back to the builtin default flow")
	}
	user := []byte(`{"layoutV":78,"nodes":[{"id":"user"}],"edges":[]}`)
	s.SetDefaultFlow(user)
	if got := string(s.EffectiveFlow()); got != string(user) {
		t.Fatalf("user default should win over builtin, got %q", got)
	}
	live := []byte(`{"layoutV":78,"nodes":[{"id":"live"}],"edges":[]}`)
	s.SetFlow(live)
	if got := string(s.EffectiveFlow()); got != string(live) {
		t.Fatalf("live canvas should win over the user default, got %q", got)
	}
}
