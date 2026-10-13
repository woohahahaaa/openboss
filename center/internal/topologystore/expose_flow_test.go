// 链接完整性校验端到端（存量旧画布兜底）+ 出厂画布「值内联」不变量：
//
//	容器 data.exposed[]        历史面板暴露项（提升机制已整体移除）
//	内部 data.values[参数]     历史 {"$expose":"e1"} 链接对象（执行期不再解析）
//
// 提升机制移除后（见 base/expose.go），画布保存（topologystore.ValidateFlow）
// 与引擎构建（base.NewEngine）仍跑同一套链接形态校验：
//
//	悬空 id / 类型不匹配 → 告警级（画布照跑，取值一律按字面量，链接形态为空）；
//	循环提升           → 硬错误（拒绝保存 / 拒绝构建）。
//
// 出厂画布已把全部值内联为字面量（TestBuiltinFlowInlinesSweepTunables 钉住），
// 这里的校验只为手改或跨版本残留的旧画布兜底。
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

// sweepGraceConstant 出厂扫表链的「终态宽限秒数」常量：值已内联为字面量
// （曾经是提升到 foreach-1 容器面板的 {"$expose":"e1"} 链接）。
const sweepGraceConstant = "center/internal/nodelogic/constant.go#Constant#29"

// TestBuiltinFlowInlinesSweepTunables 出厂画布不携带任何提升痕迹：没有
// data.exposed[] 段，也没有 {"$expose":…} 链接对象——终态宽限秒数是常量节点
// 上的字面量 300；链接校验（保存路径与引擎构建）全绿。
func TestBuiltinFlowInlinesSweepTunables(t *testing.T) {
	var doc struct {
		Nodes []struct {
			ID   string `json:"id"`
			Data struct {
				CustomTitle string                     `json:"customTitle"`
				Exposed     []json.RawMessage          `json:"exposed"`
				Values      map[string]json.RawMessage `json:"values"`
			} `json:"data"`
		} `json:"nodes"`
	}
	flow := BuiltinDefaultFlow()
	if err := json.Unmarshal(flow, &doc); err != nil {
		t.Fatalf("flow unmarshal: %v", err)
	}
	if bytes.Contains(flow, []byte("$expose")) {
		t.Fatal("出厂画布不应再含 $expose 链接对象（值已内联为字面量）")
	}
	byID := map[string]int{}
	for i, n := range doc.Nodes {
		byID[n.ID] = i
	}
	for _, n := range doc.Nodes {
		if len(n.Data.Exposed) > 0 {
			t.Fatalf("节点 %s 不应再带 exposed 段", n.ID)
		}
	}
	// 终态宽限秒数：常量节点直接携带字面量 300（不再经容器面板解析）。
	ni, ok := byID[sweepGraceConstant]
	if !ok {
		t.Fatalf("出厂画布缺少节点 %s", sweepGraceConstant)
	}
	var value string
	if err := json.Unmarshal(doc.Nodes[ni].Data.Values["value"], &value); err != nil {
		t.Fatalf("%s 的 value 不是字面量: %v", sweepGraceConstant, err)
	}
	if value != "300" {
		t.Fatalf("%s 的 value = %q, want 300", sweepGraceConstant, value)
	}
	if got := doc.Nodes[ni].Data.CustomTitle; got != "终态宽限秒数" {
		t.Fatalf("常量标题 = %q, want 终态宽限秒数", got)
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

// TestBuiltinFlowGraceLiteralDrivesEviction 终态宽限秒数由常量节点的字面量
// 提供：出厂 300 → 静默 400s 的行被剔除；改成 60 → 静默 100s 的行也被剔除；
// 改成 1000 → 静默 400s 的行保留。改的是常量字面量，不是任何提升面板。
func TestBuiltinFlowGraceLiteralDrivesEviction(t *testing.T) {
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

	// 出厂字面量 300：100s 的行留着，400s 的行被剔。
	runSweepOnce(t, BuiltinDefaultFlow())
	if _, ok := sh.Find("A"); !ok {
		t.Fatal("静默 100s 的行在宽限 300s 下被误删（常量字面量没被内部条件读到？）")
	}
	if _, ok := sh.Find("B"); ok {
		t.Fatal("静默 400s 的行没被剔除")
	}

	// 常量改成 60：A（静默 100s）应被剔除——改的是常量节点的字面量。
	runSweepOnce(t, withNodeValue(t, BuiltinDefaultFlow(), sweepGraceConstant, "value", "60"))
	if _, ok := sh.Find("A"); ok {
		t.Fatal("宽限常量改成 60 后，静默 100s 的行没被剔除")
	}

	// 常量改成 1000：新的静默 400s 行保留（同一份画布只差字面量）。
	mk("C", 400)
	runSweepOnce(t, withNodeValue(t, BuiltinDefaultFlow(), sweepGraceConstant, "value", "1000"))
	if _, ok := sh.Find("C"); !ok {
		t.Fatal("宽限常量改成 1000 后，静默 400s 的行被误删")
	}
}

// TestValidateFlowRejectsLinkProblems 后端画布校验路径（topologystore）：
// 循环提升是硬错误——ValidateFlow 拒绝并给出原因；悬空链接是告警级——
// 画布照跑（链接不再解析，取值一律按字面量处理），只通过 LinkIssues 列出来。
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
	if uerr != nil || !strings.Contains(decoded, "没有任何祖先容器暴露") {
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
