// 编组参数提升（Promote / Expose to Parent）端到端：出厂画布上「1s 扫表链」
// 把两个常量（终态宽限秒数 / 冷冻递减写入值）提升到容器面板上——
//
//	容器 data.exposed[]        面板上的暴露项（值的唯一归属地）
//	内部常量 data.values.value {"$expose":"e1"}（链接对象，执行期才解析）
//
// 改面板上的值 → 内部节点拿到新值 → 行为随面板改变。证明提升链路（数据模型 +
// 引擎解析 + 出厂画布接线）在生产画布上真的通了，而不只是单测里的玩具画布。
package topologystore

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic"
	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// exposeSweepFlow 出厂画布上的提升点：1s 扫表容器 foreach-1 面板上的三条
// 暴露参数（终态宽限秒数 / 冷冻递减写入值 / 子会话活跃状态清单）。
const (
	exposeSweepContainer = "foreach-1"
	exposeGraceID        = "e1"
	exposeFreezeID       = "e2"
	exposeSubsessionID   = "e3"
)

// TestBuiltinFlowExposesSweepTunables 出厂画布确实把两个扫表常量提升到了
// 容器面板上，且链接完整性校验干净（悬空/类型/循环提升全无）。
func TestBuiltinFlowExposesSweepTunables(t *testing.T) {
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Data struct {
				Exposed []struct {
					ID    string `json:"id"`
					Label string `json:"label"`
					Type  string `json:"type"`
					Value string `json:"value"`
					Src   struct {
						Node  string `json:"node"`
						Param string `json:"param"`
					} `json:"src"`
				} `json:"exposed"`
				Values map[string]json.RawMessage `json:"values"`
			} `json:"data"`
		} `json:"nodes"`
	}
	flow := BuiltinDefaultFlow()
	if err := json.Unmarshal(flow, &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	byID := map[string]int{}
	for i, n := range doc.Nodes {
		byID[n.ID] = i
	}
	// 面板：两条暴露参数，值与出厂值一致。
	ci, ok := byID[exposeSweepContainer]
	if !ok {
		t.Fatalf("出厂画布缺少容器 %s", exposeSweepContainer)
	}
	exposed := map[string]string{}
	for _, e := range doc.Nodes[ci].Data.Exposed {
		exposed[e.ID] = e.Value + "|" + e.Label + "|" + e.Type
	}
	if got := exposed[exposeGraceID]; got != "300|终态宽限秒数|number" {
		t.Fatalf("终态宽限秒数暴露项 = %q", got)
	}
	if got := exposed[exposeFreezeID]; got != `{"Freezing":"-1"}|冷冻递减写入值|json` {
		t.Fatalf("冷冻递减写入值暴露项 = %q", got)
	}
	// 内部常量：值确实换成了链接对象（不是字面量副本）。
	for _, tc := range []struct{ node, id string }{
		{"center/internal/nodelogic/constant.go#Constant#29", exposeGraceID},
		{"center/internal/nodelogic/constant.go#Constant#30", exposeFreezeID},
	} {
		ni, ok := byID[tc.node]
		if !ok {
			t.Fatalf("出厂画布缺少节点 %s", tc.node)
		}
		want := tc.id
		var link struct {
			Expose string `json:"$expose"`
		}
		if err := json.Unmarshal(doc.Nodes[ni].Data.Values["value"], &link); err != nil {
			t.Fatalf("%s 的 value 不是链接对象: %v", tc.node, err)
		}
		if link.Expose != want {
			t.Fatalf("%s 的 value 链接 = %q, want %q", tc.node, link.Expose, want)
		}
	}
	// 校验路径（topologystore）与引擎构建都干净。
	if err := ValidateFlow(flow); err != nil {
		t.Fatalf("ValidateFlow: %v", err)
	}
	if issues, err := LinkIssues(flow); err != nil || len(issues) != 0 {
		t.Fatalf("出厂画布链接应全绿: %v / %v", issues, err)
	}
	eng, err := base.NewEngine(flow, nodelogic.NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if issues := eng.LinkIssues(); len(issues) != 0 {
		t.Fatalf("引擎告警应为空: %+v", issues)
	}
}

// TestBuiltinFlowExposedGraceDrivesEviction 终态宽限秒数由容器面板提供：
// 面板 300 → 静默 400s 的行被剔除；面板改成 60 → 静默 100s 的行也被剔除；
// 面板改成 1000 → 静默 400s 的行保留。改的是面板值，不是内部常量。
func TestBuiltinFlowExposedGraceDrivesEviction(t *testing.T) {
	sh := newGraceSheet(t)
	now := time.Now().Unix()
	mk := func(id string, ago int64) {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State", NewValue: "system_error", Mode: "writeThenRead",
		})
		sh.SetLastActivityAt(id, now-ago)
	}
	mk("A", 100)
	mk("B", 400)

	// 出厂面板值 300：100s 的行留着，400s 的行被剔。
	runSweepOnce(t, BuiltinDefaultFlow())
	if _, ok := sh.Find("A"); !ok {
		t.Fatal("静默 100s 的行在宽限 300s 下被误删（面板值没被内部条件读到？）")
	}
	if _, ok := sh.Find("B"); ok {
		t.Fatal("静默 400s 的行没被剔除")
	}

	// 面板改成 60：A（静默 100s）应被剔除——改的是容器面板上的值。
	runSweepOnce(t, withExposedValue(t, BuiltinDefaultFlow(), exposeSweepContainer, exposeGraceID, "60"))
	if _, ok := sh.Find("A"); ok {
		t.Fatal("面板宽限改成 60 后，静默 100s 的行没被剔除")
	}

	// 面板改成 1000：新的静默 400s 行保留（同一份画布只差面板值）。
	mk("C", 400)
	runSweepOnce(t, withExposedValue(t, BuiltinDefaultFlow(), exposeSweepContainer, exposeGraceID, "1000"))
	if _, ok := sh.Find("C"); !ok {
		t.Fatal("面板宽限改成 1000 后，静默 400s 的行被误删")
	}
}

// TestBuiltinFlowExposedFreezeWriteDrivesSweep 冷冻递减写入值由容器面板提供：
// 出厂面板值 {"Freezing":"-1"} → 每拍自减 1；面板改成 {"Freezing":"7"} →
// 冷冻中的会话被写成 7（写入值取自面板，不是内部常量）。
func TestBuiltinFlowExposedFreezeWriteDrivesSweep(t *testing.T) {
	sh := newGraceSheet(t)
	for _, id := range []string{"Z", "Y"} {
		sh.EnsureNodeForHost("opencode", "h1", id, nil)
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State", NewValue: "working", Mode: "writeThenRead",
		})
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "Freezing", NewValue: "3", Mode: "writeThenRead",
		})
	}
	// 出厂面板值：-1 自减。
	runSweepOnce(t, BuiltinDefaultFlow())
	if n, _ := sh.Find("Z"); n.Freezing != 2 {
		t.Fatalf("出厂面板值下 freezing = %d, want 2", n.Freezing)
	}
	// 面板改成绝对值 7：同一份画布只差面板值。
	runSweepOnce(t, withExposedValue(t, BuiltinDefaultFlow(), exposeSweepContainer, exposeFreezeID, `{"Freezing":"7"}`))
	if n, _ := sh.Find("Y"); n.Freezing != 7 {
		t.Fatalf("面板写入值下 freezing = %d, want 7", n.Freezing)
	}
}

// TestBuiltinFlowExposedSubsessionStatesDrivePromotion 子会话活跃状态清单由
// 容器面板提供，并真的驱动扫表链的 Subsession Check：出厂面板值下 working
// 子会话把父提升为 subsession_working；改名子状态只有在面板清单加上它之后
// 才计数（内部节点只持有 {"$expose":"e3"} 链接）。面板改值 = 改内部判定口径。
func TestBuiltinFlowExposedSubsessionStatesDrivePromotion(t *testing.T) {
	sh := newGraceSheet(t)
	mk := func(id, parent, state string) {
		var ancestors []string
		if parent != "" {
			ancestors = []string{parent}
		}
		sh.EnsureNodeForHost("opencode", "h1", id, ancestors)
		base.EditSheet(base.SheetOption{
			Sheet: "会话活动表", SheetID: "t", KeyField: "sessionID", KeyValue: id,
			WriteField: "State", NewValue: state, Mode: "writeThenRead",
		})
	}
	mk("P", "", "working")
	mk("C", "P", "working")
	mk("Q", "", "working")
	mk("QC", "Q", "custom_running")

	// 出厂面板清单：working 计数 → P 提升；custom_running 不计数 → Q 不动。
	runSweepOnce(t, BuiltinDefaultFlow())
	if n, _ := sh.Find("P"); n.State != "subsession_working" {
		t.Fatalf("P 有 working 子会话应提升 subsession_working，got %q", n.State)
	}
	if n, _ := sh.Find("Q"); n.State != "working" {
		t.Fatalf("Q 的子状态不在面板清单里，不该提升，got %q", n.State)
	}

	// 面板改值：清单只留 custom_running——Q 提升，P 退回（working 不再命中）。
	runSweepOnce(t, withExposedValue(t, BuiltinDefaultFlow(), exposeSweepContainer, exposeSubsessionID, "custom_running"))
	if n, _ := sh.Find("Q"); n.State != "subsession_working" {
		t.Fatalf("面板清单含 custom_running 后 Q 应提升，got %q", n.State)
	}
	if n, _ := sh.Find("P"); n.State != "working" {
		t.Fatalf("面板清单不再含 working 后 P 应退回 working，got %q", n.State)
	}
}

// TestValidateFlowRejectsLinkProblems 后端画布校验路径（topologystore）：
// 循环提升是硬错误——ValidateFlow 拒绝并给出原因；悬空链接是告警级——
// 画布照跑（引擎按声明默认值回落），只通过 LinkIssues 列出来。
func TestValidateFlowRejectsLinkProblems(t *testing.T) {
	// 循环提升：mid 在 outer 内部，却承载「来源是 outer」的暴露项。
	cycle := []byte(`{"layoutV":82,"nodes":[
		{"id":"outer","type":"group","data":{"title":"外层","children":["mid"]}},
		{"id":"mid","type":"group","data":{"title":"内层","children":[],"parent":"outer",
			"exposed":[{"id":"e1","type":"number","value":"1","src":{"node":"outer","param":"value"}}]}}
	]}`)
	err := ValidateFlow(cycle)
	if err == nil {
		t.Fatal("循环提升应被拒绝")
	}
	if !strings.Contains(err.Error(), "循环提升") {
		t.Fatalf("拒绝原因应可读: %v", err)
	}
	if issues, lerr := LinkIssues(cycle); lerr != nil || len(issues) != 1 {
		t.Fatalf("LinkIssues 应列出这条问题: %v / %v", issues, lerr)
	}

	// 悬空链接：id 没有任何祖先容器承载 → 告警，不拒绝。
	dangling := []byte(`{"layoutV":82,"nodes":[
		{"id":"box","type":"group","data":{"title":"组","children":["inner"]}},
		{"id":"inner","type":"function","data":{
			"node":{"name":"Constant","params":[{"name":"value","type":"string","hasDefault":true,"defaultText":"D"}]},
			"values":{"value":{"$expose":"gone"}},"parent":"box"}}
	]}`)
	if err := ValidateFlow(dangling); err != nil {
		t.Fatalf("悬空链接是告警级，不该拒绝画布: %v", err)
	}
	if issues, lerr := LinkIssues(dangling); lerr != nil || len(issues) != 1 {
		t.Fatalf("LinkIssues 应列出悬空问题: %v / %v", issues, lerr)
	}
	// 坏 JSON：解析失败要报错（画布坏了与画布合法必须能区分）。
	if err := ValidateFlow([]byte("{")); err == nil {
		t.Fatal("坏 JSON 应报错")
	}
}

// TestCanvasHandlerLinkPolicy 画布保存/读取路径（topologystore.Handler）的链接
// 完整性策略：硬错误（循环提升）422 + 原因、原画布不动；告警（悬空）照存，
// 问题清单随 X-Canvas-Link-Warnings 头返回——GET 存量画布时同样带上。
func TestCanvasHandlerLinkPolicy(t *testing.T) {
	s, err := LoadFrom(filepath.Join(t.TempDir(), "topology.json"))
	if err != nil {
		t.Fatal(err)
	}
	h := Handler(s)

	// cycle 故意不带 features 标记：坏画布的拒绝原因必须是链接校验（先于
	// 功能标记检查），否则用户看到的原因会误导。
	cycle := []byte(`{"layoutV":82,"nodes":[
		{"id":"outer","type":"group","data":{"title":"外层","children":["mid"]}},
		{"id":"mid","type":"group","data":{"title":"内层","children":[],"parent":"outer",
			"exposed":[{"id":"e1","type":"number","value":"1","src":{"node":"outer","param":"value"}}]}}
	]}`)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/ui/topology/flow", bytes.NewReader(cycle)))
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("循环提升应被拒绝（422），got %d (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "循环提升") {
		t.Fatalf("拒绝原因应可读: %s", rec.Body.String())
	}
	if len(s.Flow()) != 0 {
		t.Fatal("被拒绝的画布不得落盘")
	}

	// 悬空是告警级：画布带全量功能标记时照存。
	dangling := []byte(`{"layoutV":82,"features":` + requiredFeaturesJSON(t) + `,"nodes":[
		{"id":"box","type":"group","data":{"title":"组","children":["inner"]}},
		{"id":"inner","type":"function","data":{
			"node":{"name":"Constant","params":[{"name":"value","type":"string","hasDefault":true,"defaultText":"D"}]},
			"values":{"value":{"$expose":"gone"}},"parent":"box"}}
	]}`)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/ui/topology/flow", bytes.NewReader(dangling)))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("悬空是告警级，画布照存，got %d (%s)", rec.Code, rec.Body.String())
	}
	if len(s.Flow()) == 0 {
		t.Fatal("告警级画布应已落盘")
	}
	hdr := rec.Header().Get(canvasLinkWarningHeader)
	if hdr == "" {
		t.Fatal("悬空问题应随 X-Canvas-Link-Warnings 头返回")
	}
	decoded, uerr := url.QueryUnescape(hdr)
	if uerr != nil || !strings.Contains(decoded, "悬空") {
		t.Fatalf("响应头应能解出悬空问题: %q / %v", decoded, uerr)
	}

	// GET 读取路径同样带存量画布的告警。
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/ui/topology/flow", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET = %d", rec.Code)
	}
	if rec.Header().Get(canvasLinkWarningHeader) == "" {
		t.Fatal("GET 应带存量画布的链接告警")
	}
}

// withExposedValue 复制出厂画布，把容器面板上某条暴露参数的值改成新值
// （模拟用户在编组面板上改值后画布落盘）。
func withExposedValue(t *testing.T, flow []byte, containerID, exposeID, value string) []byte {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal(flow, &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	nodes, _ := doc["nodes"].([]any)
	patched := false
	for _, raw := range nodes {
		n, _ := raw.(map[string]any)
		if n["id"] != containerID {
			continue
		}
		data, _ := n["data"].(map[string]any)
		list, _ := data["exposed"].([]any)
		for _, rawEntry := range list {
			entry, _ := rawEntry.(map[string]any)
			if entry["id"] != exposeID {
				continue
			}
			entry["value"] = value
			patched = true
		}
	}
	if !patched {
		t.Fatalf("画布 %s 面板上没有暴露参数 %s", containerID, exposeID)
	}
	out, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("flow marshal: %v", err)
	}
	return out
}
