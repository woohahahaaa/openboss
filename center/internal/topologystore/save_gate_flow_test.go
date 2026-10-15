// 画布保存路径的功能标记门（见 stale.go）：旧标签页 / 任何客户端若 PUT 一份
// 缺功能标记的画布，必须被 422 拒绝且不改写存档——否则那台机器会一直跑一份
// 没有 deleted/freeze-countdown/deadline 分支的画布，直到下次重启。
// 这里钉住门本身：拒绝 + 原因可读 + 存档字节不变 + 不备份；带标记的画布照
// 存；空 body（清空）照旧；default-flow 槽位同一套。
package topologystore

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// putCanvas 往 path PUT 一份 body，返回记录器。
func putCanvas(t *testing.T, h http.Handler, url, body string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, url, strings.NewReader(body)))
	return rec
}

// readFile 读取文件内容（字节比对用）。
func readFile(t *testing.T, path string) []byte {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return raw
}

// TestSaveRejectsCanvasMissingFeatures：缺功能标记的保存被 422 拒绝，原因
// 点名全部缺失模块；内存画布与落盘文件逐字节不变；不产生备份（与加载路径
// 的备份重建不同——服务端无法替客户端补出新分支，只拒绝，不写）。
func TestSaveRejectsCanvasMissingFeatures(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	s, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	h := Handler(s)

	good := `{"layoutV":82,"features":` + requiredFeaturesJSON(t) + `,"nodes":[{"id":"live"}],"edges":[]}`
	if rec := putCanvas(t, h, "/api/ui/topology/flow", good); rec.Code != http.StatusNoContent {
		t.Fatalf("带标记的保存应成功，got %d (%s)", rec.Code, rec.Body.String())
	}
	before := readFile(t, path)

	stale := `{"layoutV":82,"nodes":[{"id":"legacy"}],"edges":[]}`
	rec := putCanvas(t, h, "/api/ui/topology/flow", stale)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("缺功能标记的保存应被拒绝（422），got %d (%s)", rec.Code, rec.Body.String())
	}
	want := "画布缺少必需模块：" + strings.Join(requiredCanvasFeatures, "、") + "（请刷新页面以载入新版画布）"
	if got := strings.TrimSpace(rec.Body.String()); got != want {
		t.Fatalf("422 body = %q, want %q", got, want)
	}
	if got := string(s.Flow()); got != good {
		t.Fatalf("被拒绝的保存不得改写内存画布: got %q", got)
	}
	if after := readFile(t, path); string(after) != string(before) {
		t.Fatal("被拒绝的保存不得改写落盘文件")
	}
	if backups := backupFiles(t, path); len(backups) != 0 {
		t.Fatalf("保存被拒时不应产生备份: %v", backups)
	}
	// GET 仍返回被拒保存写入前的画布。
	getRec := httptest.NewRecorder()
	h.ServeHTTP(getRec, httptest.NewRequest(http.MethodGet, "/api/ui/topology/flow", nil))
	if getRec.Code != http.StatusOK || getRec.Body.String() != good {
		t.Fatalf("GET after rejected save = %d %q", getRec.Code, getRec.Body.String())
	}
}

// TestSaveRejectNamesOnlyMissingFeatures：只缺哪几个就点名哪几个，不误伤
// 已声明的标记。
func TestSaveRejectNamesOnlyMissingFeatures(t *testing.T) {
	s, err := LoadFrom(filepath.Join(t.TempDir(), "topology.json"))
	if err != nil {
		t.Fatal(err)
	}
	h := Handler(s)

	partial := `{"layoutV":82,"features":["freeze-countdown"],"nodes":[],"edges":[]}`
	rec := putCanvas(t, h, "/api/ui/topology/flow", partial)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("缺功能标记的保存应被拒绝（422），got %d (%s)", rec.Code, rec.Body.String())
	}
	// 只缺哪几个就点名哪几个（按 requiredCanvasFeatures 的声明顺序，除已声明的
	// freeze-countdown 外全缺）。
	missing := make([]string, 0, len(requiredCanvasFeatures))
	for _, f := range requiredCanvasFeatures {
		if f != "freeze-countdown" {
			missing = append(missing, f)
		}
	}
	want := "画布缺少必需模块：" + strings.Join(missing, "、") + "（请刷新页面以载入新版画布）"
	if got := strings.TrimSpace(rec.Body.String()); got != want {
		t.Fatalf("422 body = %q, want %q", got, want)
	}
}

// TestSaveAcceptsAndPersistsCanvasWithFeatures：带全量标记的保存照旧成功并
// 落盘；重载后仍是原文（加载路径不会再重建/备份它）。
func TestSaveAcceptsAndPersistsCanvasWithFeatures(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	s, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	h := Handler(s)

	doc := `{"layoutV":82,"features":` + requiredFeaturesJSON(t) + `,"nodes":[{"id":"live"}],"edges":[]}`
	if rec := putCanvas(t, h, "/api/ui/topology/flow", doc); rec.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d (%s)", rec.Code, rec.Body.String())
	}
	if got := string(s.Flow()); got != doc {
		t.Fatalf("Flow() after PUT = %q", got)
	}
	re, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(re.Flow()); got != doc {
		t.Fatalf("Flow() after reload = %q", got)
	}
	if notes := re.StaleCanvasNotes(); len(notes) != 0 {
		t.Fatalf("带标记的画布重载不应触发重建: %v", notes)
	}
}

// TestSaveEmptyBodyStillClears：空 body 清空槽位，不跑校验/功能门。
func TestSaveEmptyBodyStillClears(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	s, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	h := Handler(s)

	doc := `{"layoutV":82,"features":` + requiredFeaturesJSON(t) + `,"nodes":[{"id":"live"}],"edges":[]}`
	if rec := putCanvas(t, h, "/api/ui/topology/flow", doc); rec.Code != http.StatusNoContent {
		t.Fatalf("seed PUT = %d", rec.Code)
	}
	if rec := putCanvas(t, h, "/api/ui/topology/flow", ""); rec.Code != http.StatusNoContent {
		t.Fatalf("clear PUT = %d (%s)", rec.Code, rec.Body.String())
	}
	if got := len(s.Flow()); got != 0 {
		t.Fatalf("clear 后内存画布应为空，got %d bytes", got)
	}
	re, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(re.Flow()); got != 0 {
		t.Fatalf("clear 后重载画布应为空，got %d bytes", got)
	}
}

// TestDefaultFlowSaveRejectsCanvasMissingFeatures：「设为默认拓扑」槽位同一
// 道门：缺功能标记的默认拓扑保存被 422 拒绝，用户快照与落盘文件不变。
func TestDefaultFlowSaveRejectsCanvasMissingFeatures(t *testing.T) {
	path := filepath.Join(t.TempDir(), "topology.json")
	s, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	h := Handler(s)

	good := `{"layoutV":82,"features":` + requiredFeaturesJSON(t) + `,"nodes":[{"id":"user-default"}],"edges":[]}`
	if rec := putCanvas(t, h, "/api/ui/topology/default-flow", good); rec.Code != http.StatusNoContent {
		t.Fatalf("带标记的默认拓扑保存应成功，got %d (%s)", rec.Code, rec.Body.String())
	}
	before := readFile(t, path)

	stale := `{"layoutV":82,"nodes":[{"id":"old-default"}],"edges":[]}`
	rec := putCanvas(t, h, "/api/ui/topology/default-flow", stale)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("缺功能标记的默认拓扑保存应被拒绝（422），got %d (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "画布缺少必需模块") {
		t.Fatalf("422 原因应点名缺失模块: %s", rec.Body.String())
	}
	if got := string(s.DefaultFlow()); got != good {
		t.Fatalf("被拒绝的保存不得改写默认拓扑: got %q", got)
	}
	if after := readFile(t, path); string(after) != string(before) {
		t.Fatal("被拒绝的默认拓扑保存不得改写落盘文件")
	}
	if backups := backupFiles(t, path); len(backups) != 0 {
		t.Fatalf("保存被拒时不应产生备份: %v", backups)
	}
}
