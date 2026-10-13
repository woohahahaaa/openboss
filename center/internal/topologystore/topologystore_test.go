package topologystore

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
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

	flow := []byte(`{"layoutV":24,"features":` + requiredFeaturesJSON(t) + `,"nodes":[],"edges":[]}`)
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

	doc := `{"layoutV":24,"features":` + requiredFeaturesJSON(t) + `,"nodes":[{"id":"a"}]}`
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
	doc := `{"layoutV":24,"features":` + requiredFeaturesJSON(t) + `}`
	h1.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/ui/topology/flow", strings.NewReader(doc)))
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
// 空槽位的 GET 回落到出厂内嵌画布：浏览器在没有已存画布时取服务器默认，
// 而不是回落到过期的前端快照。
func TestHandlerDefaultFlow(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	s, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	h := Handler(s)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/ui/topology/default-flow", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("empty GET = %d, want 200 with the built-in canvas", rec.Code)
	}
	if got := rec.Body.String(); got != string(BuiltinDefaultFlow()) {
		t.Fatalf("empty GET body is not the built-in canvas (%d bytes)", len(got))
	}
	doc := `{"layoutV":78,"features":` + requiredFeaturesJSON(t) + `,"nodes":[{"id":"a"}],"edges":[]}`
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/ui/topology/default-flow", strings.NewReader(doc)))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d", rec.Code)
	}
	// 落盘往返：新 Store 从同一路径加载后仍能取到；GET 返回用户快照本身。
	s2, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(s2.DefaultFlow()); got != doc {
		t.Fatalf("DefaultFlow after reload = %q", got)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/ui/topology/default-flow", nil))
	if got := rec.Body.String(); got != doc {
		t.Fatalf("GET after PUT = %q, want the saved snapshot", got)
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
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/ui/topology/default-flow", nil))
	if got := rec.Body.String(); got != string(BuiltinDefaultFlow()) {
		t.Fatalf("GET after clear must fall back to the built-in canvas again")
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

// requiredFeaturesJSON renders the required-feature list as a JSON array so
// fixtures can embed it next to layoutV.
func requiredFeaturesJSON(t *testing.T) string {
	t.Helper()
	b, err := json.Marshal(requiredCanvasFeatures)
	if err != nil {
		t.Fatalf("marshal features: %v", err)
	}
	return string(b)
}

// writeDiskDoc writes one topology.json the way the store persists it and
// returns the raw bytes for backup-content comparison.
func writeDiskDoc(t *testing.T, path, flow, versions, defaultFlow string) []byte {
	t.Helper()
	raw, err := json.Marshal(disk{Flow: flow, Versions: versions, DefaultFlow: defaultFlow})
	if err != nil {
		t.Fatalf("marshal disk: %v", err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
	return raw
}

func backupFiles(t *testing.T, path string) []string {
	t.Helper()
	backups, err := filepath.Glob(path + ".bak-*")
	if err != nil {
		t.Fatalf("glob backups: %v", err)
	}
	return backups
}

// TestBuiltinDefaultFlowCarriesRequiredFeatures 钉住出厂画布自身带全量功能
// 标记：它既是被重建的产物（下一次加载不再重建），也是前端
// hasRequiredCanvasFeatures 的对照物。漏标一处 = 每次启动都备份重建一遍。
func TestBuiltinDefaultFlowCarriesRequiredFeatures(t *testing.T) {
	if missing := missingCanvasFeatures(string(BuiltinDefaultFlow())); len(missing) != 0 {
		t.Fatalf("出厂画布缺少功能标记 %v", missing)
	}
}

// TestCanvasWithRequiredFeaturesLoadsUntouched：当前构建存的画布（带全量
// features）原样加载——不重建、不备份、不改写（无重建抖动）。
func TestCanvasWithRequiredFeaturesLoadsUntouched(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	fresh := `{"layoutV":82,"features":` + requiredFeaturesJSON(t) + `,"nodes":[{"id":"a"}],"edges":[]}`
	raw := writeDiskDoc(t, path, fresh, `[{"id":"v1"}]`, "")

	s, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(s.Flow()); got != fresh {
		t.Fatalf("带标记的画布不应被重写: got %q", got)
	}
	if notes := s.StaleCanvasNotes(); len(notes) != 0 {
		t.Fatalf("带标记的画布不应有重建记录: %v", notes)
	}
	if err := s.StaleCanvasRebuildErr(); err != nil {
		t.Fatalf("unexpected rebuild error: %v", err)
	}
	if backups := backupFiles(t, path); len(backups) != 0 {
		t.Fatalf("不应产生备份: %v", backups)
	}
	if got, _ := os.ReadFile(path); string(got) != string(raw) {
		t.Fatal("带标记的画布落盘内容被改写")
	}
}

// TestStaleCanvasBackedUpAndRebuiltOnce：老构建的存档（缺功能标记）加载即
// 备份 + 按出厂默认图重建；第二次加载保持重建结果、不再备份。
func TestStaleCanvasBackedUpAndRebuiltOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	stale := `{"layoutV":81,"nodes":[{"id":"legacy"}],"edges":[]}`
	versions := `[{"id":"v1","label":"版本 1"}]`
	raw := writeDiskDoc(t, path, stale, versions, "")

	s, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(s.Flow()); got != string(BuiltinDefaultFlow()) {
		t.Fatalf("陈旧画布应被重建为出厂默认图，got %d bytes", len(got))
	}
	if got := string(s.Versions()); got != versions {
		t.Fatalf("版本快照不应被动: %q", got)
	}
	notes := s.StaleCanvasNotes()
	if len(notes) != 1 {
		t.Fatalf("应恰好一条重建记录: %v", notes)
	}
	for _, want := range []string{"stored canvas lacks", "deleted-branch", "rebuilt from factory default", "backup: "} {
		if !strings.Contains(notes[0], want) {
			t.Fatalf("重建记录缺少 %q: %s", want, notes[0])
		}
	}
	backups := backupFiles(t, path)
	if len(backups) != 1 {
		t.Fatalf("应恰好一个备份: %v", backups)
	}
	if got, err := os.ReadFile(backups[0]); err != nil || string(got) != string(raw) {
		t.Fatalf("备份内容必须等于重建前的文件: err=%v", err)
	}

	// 第二次加载：盘上已是出厂默认图（带标记）→ 原样加载，不再备份/重建。
	s2, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if notes := s2.StaleCanvasNotes(); len(notes) != 0 {
		t.Fatalf("重建结果再次加载不应重复重建: %v", notes)
	}
	if got := string(s2.Flow()); got != string(BuiltinDefaultFlow()) {
		t.Fatal("第二次加载应保持重建后的画布")
	}
	if backups := backupFiles(t, path); len(backups) != 1 {
		t.Fatalf("第二次加载不应新增备份: %v", backups)
	}
}

// TestStaleDefaultCanvasCleared：用户「设为默认拓扑」快照缺功能标记时同样
// 备份 + 废止（回落出厂默认图），免得 live 画布为空时引擎仍在跑老默认图。
func TestStaleDefaultCanvasCleared(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	staleDefault := `{"layoutV":81,"nodes":[{"id":"old-default"}],"edges":[]}`
	raw := writeDiskDoc(t, path, "", "", staleDefault)

	s, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(s.DefaultFlow()); got != "" {
		t.Fatalf("陈旧默认快照应被废止（回落出厂默认图），got %q", got)
	}
	if got := string(s.EffectiveFlow()); got != string(BuiltinDefaultFlow()) {
		t.Fatal("引擎应回落到出厂默认图")
	}
	notes := s.StaleCanvasNotes()
	if len(notes) != 1 || !strings.Contains(notes[0], "stored default canvas lacks") {
		t.Fatalf("默认快照重建记录不符: %v", notes)
	}
	backups := backupFiles(t, path)
	if len(backups) != 1 {
		t.Fatalf("应恰好一个备份: %v", backups)
	}
	if got, err := os.ReadFile(backups[0]); err != nil || string(got) != string(raw) {
		t.Fatalf("备份内容必须等于重建前的文件: err=%v", err)
	}
}

// TestMissingCanvasFeatures：缺标记 / 坏 JSON 都算陈旧；空白画布不检查。
func TestMissingCanvasFeatures(t *testing.T) {
	if missing := missingCanvasFeatures(""); missing != nil {
		t.Fatalf("空画布无标记可言: %v", missing)
	}
	if missing := missingCanvasFeatures(`{"features":` + requiredFeaturesJSON(t) + `}`); missing != nil {
		t.Fatalf("全量标记不应有缺失: %v", missing)
	}
	missing := missingCanvasFeatures(`{"features":["freeze-countdown"]}`)
	if len(missing) != len(requiredCanvasFeatures)-1 {
		t.Fatalf("只声明 freeze-countdown 时应缺其余全部: %v", missing)
	}
	if missing := missingCanvasFeatures("{not json"); len(missing) != len(requiredCanvasFeatures) {
		t.Fatalf("坏 JSON 视为全缺: %v", missing)
	}
}
