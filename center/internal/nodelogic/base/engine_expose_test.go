package base

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"
)

// exposeTestRunner 记录每个节点执行时看到的参数值（规格：节点函数只看到字面量）。
type exposeTestRunner struct {
	mu     sync.Mutex
	values map[string]map[string]string
}

func (r *exposeTestRunner) run(ctx NodeContext) (any, error) {
	r.mu.Lock()
	if r.values == nil {
		r.values = map[string]map[string]string{}
	}
	cp := make(map[string]string, len(ctx.Values))
	for k, v := range ctx.Values {
		cp[k] = v
	}
	r.values[ctx.ID] = cp
	r.mu.Unlock()
	return map[string]any{"ok": true}, nil
}

// got 取某节点最近一次执行看到的参数值。
func (r *exposeTestRunner) got(id, param string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.values[id][param]
}

// debugRecorder 抓 debug console 决策（悬空链接必须留痕）。
type debugRecorder struct {
	mu     sync.Mutex
	events []string
}

func (d *debugRecorder) AppendDecision(agent, sessionID, kind, text string) {
	d.mu.Lock()
	d.events = append(d.events, kind+"|"+text)
	d.mu.Unlock()
}

func (d *debugRecorder) kinds() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]string, 0, len(d.events))
	for _, e := range d.events {
		out = append(out, strings.SplitN(e, "|", 2)[0])
	}
	return out
}

// exposeFlow 一份最小画布：编组（group）里放一个「常量」节点，它的 value
// 参数被提升到编组面板（data.exposed[]）。entry 是入口节点，把整包投给常量
// 节点（常量节点是数据源，由 runFrom 预求值）。
func exposeFlow(containerJSON, innerValues string) string {
	return `{"layoutV":81,"nodes":[
		{"id":"entry","type":"function","position":{"x":0,"y":0},"data":{"node":{"id":"triggers.go#EyeEvent","name":"EyeEvent"},"values":{}}},
		` + containerJSON + `,
		{"id":"inner","type":"function","position":{"x":2,"y":0},"data":{
			"node":{"id":"constant.go#Constant","name":"Constant","params":[
				{"name":"valueType","type":"string","hasDefault":true,"defaultText":"auto"},
				{"name":"value","type":"string","hasDefault":true,"defaultText":"DEFAULT"}]},
			"values":` + innerValues + `,"parent":"box"}}
	],"edges":[
		{"id":"e1","source":"entry","target":"inner","sourceHandle":"out","targetHandle":"in:data"}
	]}`
}

// groupContainer 一个只带 inner 成员的编组，携带给定 exposed 段。
func groupContainer(exposed string) string {
	return `{"id":"box","type":"group","position":{"x":1,"y":0},"data":{"title":"巡检组","children":["inner"],"exposed":` + exposed + `}}`
}

// TestExposeSameLevel 同层链接：内部参数解析为直属父容器面板上的当前值。
func TestExposeSameLevel(t *testing.T) {
	r := &exposeTestRunner{}
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	flow := exposeFlow(groupContainer(`[{"id":"e1","label":"终态宽限秒数","type":"string","value":"300","src":{"node":"inner","param":"value"}}]`),
		`{"value":{"$expose":"e1"}}`)
	eng, err := NewEngine([]byte(flow), r.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if len(eng.LinkIssues()) != 0 {
		t.Fatalf("合法链接不该有问题: %+v", eng.LinkIssues())
	}
	if err := eng.Run(map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if got := r.got("inner", "value"); got != "300" {
		t.Fatalf("内部节点看到的 value = %q, want 300（父级面板的值）", got)
	}
	// 解析只读：引擎视图里的画布数据仍是链接对象（没有写回字面量）。
	if id := eng.nodes["inner"].Data.Values["value"].ExposeID(); id != "e1" {
		t.Fatalf("画布被写回：values[value] = %q, want 链接 e1", eng.nodes["inner"].Data.Values["value"].Text())
	}
	// 不写回也意味着第二次执行照样解析（链接没被消费掉）。
	if err := eng.Run(map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("Run#2: %v", err)
	}
	if got := r.got("inner", "value"); got != "300" {
		t.Fatalf("第二次执行的 value = %q, want 300", got)
	}
}

// TestExposeNestedTwoLevels 嵌套两层：链接沿 data.parent 逐级上溯，命中外层
// 容器的暴露项（内层容器没有同名 id）。
func TestExposeNestedTwoLevels(t *testing.T) {
	r := &exposeTestRunner{}
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	// 外层容器 outer 暴露 e1；内层容器 mid 是 outer 的成员，inner 在 mid 里。
	flow := `{"layoutV":81,"nodes":[
		{"id":"entry","type":"function","position":{"x":0,"y":0},"data":{"node":{"id":"triggers.go#EyeEvent","name":"EyeEvent"},"values":{}}},
		{"id":"outer","type":"group","position":{"x":1,"y":0},"data":{"title":"入口 3","children":["mid"],
			"exposed":[{"id":"e1","label":"终态宽限秒数","type":"number","value":"600","src":{"node":"inner","param":"value"}}]}},
		{"id":"mid","type":"group","position":{"x":2,"y":0},"data":{"title":"逐条巡检","children":["inner"],"parent":"outer",
			"exposed":[{"id":"e2","label":"别的","type":"string","value":"keep","src":{"node":"inner","param":"valueType"}}]}},
		{"id":"inner","type":"function","position":{"x":3,"y":0},"data":{
			"node":{"id":"constant.go#Constant","name":"Constant","params":[
				{"name":"valueType","type":"string","hasDefault":true,"defaultText":"auto"},
				{"name":"value","type":"string","hasDefault":true,"defaultText":"DEFAULT"}]},
			"values":{"value":{"$expose":"e1"},"valueType":{"$expose":"e2"}},"parent":"mid"}}
	],"edges":[{"id":"e1","source":"entry","target":"inner","sourceHandle":"out","targetHandle":"in:data"}]}`
	eng, err := NewEngine([]byte(flow), r.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.Run(map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if got := r.got("inner", "value"); got != "600" {
		t.Fatalf("跨层链接 value = %q, want 600（外层容器面板）", got)
	}
	if got := r.got("inner", "valueType"); got != "keep" {
		t.Fatalf("内层容器面板 value = %q, want keep", got)
	}
}

// TestExposeDanglingFallsBackToDefault 悬空链接：父级把暴露项删了 → 回落到
// 参数声明默认值，不报错、不改画布，并上报一条 expose_dangling 决策。
func TestExposeDanglingFallsBackToDefault(t *testing.T) {
	r := &exposeTestRunner{}
	rec := &debugRecorder{}
	SetRuntime(&Runtime{})
	SetReporter(rec)
	defer func() {
		SetRuntime(nil)
		SetReporter(nil)
	}()
	// 容器没有任何 exposed 项：inner 的链接悬空。
	flow := exposeFlow(groupContainer(`[]`), `{"value":{"$expose":"gone"}}`)
	eng, err := NewEngine([]byte(flow), r.run)
	if err != nil {
		t.Fatalf("悬空链接不该让构建失败: %v", err)
	}
	if len(eng.LinkIssues()) != 1 || eng.LinkIssues()[0].Kind != "dangling" {
		t.Fatalf("应报一条悬空告警: %+v", eng.LinkIssues())
	}
	if err := eng.Run(map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if got := r.got("inner", "value"); got != "DEFAULT" {
		t.Fatalf("悬空链接应回落声明默认值 DEFAULT，got %q", got)
	}
	kinds := rec.kinds()
	if len(kinds) != 1 || kinds[0] != "expose_dangling" {
		t.Fatalf("应上报一条 expose_dangling 决策: %v", rec.events)
	}
	// 扫表链每秒执行：同一链接只上报一次（不刷屏）。
	if err := eng.Run(map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("Run#2: %v", err)
	}
	if kinds := rec.kinds(); len(kinds) != 1 {
		t.Fatalf("悬空决策重复上报: %v", rec.events)
	}
}

// TestExposeResolutionNotWrittenBack 解析不写回：画布 JSON 原样保留链接对象
// （引擎只在执行期为本次传入字面量）。
func TestExposeResolutionNotWrittenBack(t *testing.T) {
	r := &exposeTestRunner{}
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	flow := exposeFlow(groupContainer(`[{"id":"e1","type":"string","value":"300"}]`), `{"value":{"$expose":"e1"}}`)
	eng, err := NewEngine([]byte(flow), r.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.Run(map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	// 重新序列化引擎视图里的节点：values 仍是链接对象，没被换成字面量。
	raw, err := json.Marshal(eng.nodes["inner"].Data.Values)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if string(raw) != `{"value":{"$expose":"e1"}}` {
		t.Fatalf("画布数据被改写: %s", raw)
	}
}

// TestExposeLinkTypeMismatchFlagged 类型不匹配（告警级）：面板控件的取值域
// 收不住参数声明（例如把枚举参数按数字框暴露）→ 报告问题，但取值照常
// （不阻断执行）；反过来「声明是文本、面板用数字框」是允许的（画布值是文本）。
func TestExposeLinkTypeMismatchFlagged(t *testing.T) {
	r := &exposeTestRunner{}
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	// 声明里 value 是枚举（@options），面板暴露项却按 number 渲染。
	flow := `{"layoutV":81,"nodes":[
		{"id":"entry","type":"function","position":{"x":0,"y":0},"data":{"node":{"id":"triggers.go#EyeEvent","name":"EyeEvent"},"values":{}}},
		{"id":"box","type":"group","position":{"x":1,"y":0},"data":{"title":"组","children":["inner"],
			"exposed":[{"id":"e1","type":"number","value":"300","src":{"node":"inner","param":"value"}}]}},
		{"id":"inner","type":"function","position":{"x":2,"y":0},"data":{
			"node":{"id":"constant.go#Constant","name":"Constant","params":[{"name":"value","type":"string","hasDefault":true,"defaultText":"auto","enum":["auto","string","number"]}]},
			"values":{"value":{"$expose":"e1"}},"parent":"box"}}
	],"edges":[{"id":"e1","source":"entry","target":"inner","sourceHandle":"out","targetHandle":"in:data"}]}`
	eng, err := NewEngine([]byte(flow), r.run)
	if err != nil {
		t.Fatalf("类型不匹配只是告警，不该拒绝构建: %v", err)
	}
	issues := eng.LinkIssues()
	if len(issues) != 1 || issues[0].Kind != "type_mismatch" || issues[0].Hard() {
		t.Fatalf("应有一条 type_mismatch 告警: %+v", issues)
	}
	if err := eng.Run(map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if got := r.got("inner", "value"); got != "300" {
		t.Fatalf("值照常代入: %q", got)
	}

	// 文本声明 + 数字面板：允许（旧常量节点的 value 参数就是这么用的）。
	okFlow := exposeFlow(groupContainer(`[{"id":"e1","label":"终态宽限秒数","type":"number","value":"300"}]`),
		`{"value":{"$expose":"e1"}}`)
	engOK, err := NewEngine([]byte(okFlow), r.run)
	if err != nil {
		t.Fatalf("NewEngine(ok): %v", err)
	}
	if issues := engOK.LinkIssues(); len(issues) != 0 {
		t.Fatalf("文本参数配数字控件应放行: %+v", issues)
	}
}

// TestExposeCycleRejected 循环提升（硬错误）：把容器的参数暴露给它自己
// 内部的容器 → 引擎拒绝构建，原因可读。
func TestExposeCycleRejected(t *testing.T) {
	// mid 在 outer 内部，却承载「来源是 outer」的暴露项。
	flow := `{"layoutV":81,"nodes":[
		{"id":"outer","type":"group","position":{"x":0,"y":0},"data":{"title":"外层","children":["mid"]}},
		{"id":"mid","type":"group","position":{"x":1,"y":0},"data":{"title":"内层","children":[],"parent":"outer",
			"exposed":[{"id":"e1","type":"number","value":"1","src":{"node":"outer","param":"value"}}]}}
	]}`
	_, err := NewEngine([]byte(flow), func(NodeContext) (any, error) { return nil, nil })
	if err == nil {
		t.Fatal("循环提升应拒绝构建")
	}
	if !strings.Contains(err.Error(), "循环提升") {
		t.Fatalf("错误原因应可读: %v", err)
	}

	// 自指（来源就是自己）同样拒绝。
	selfFlow := `{"layoutV":81,"nodes":[
		{"id":"box","type":"group","position":{"x":0,"y":0},"data":{"title":"组","children":[],
			"exposed":[{"id":"e1","type":"number","value":"1","src":{"node":"box","param":"value"}}]}}
	]}`
	if _, err := NewEngine([]byte(selfFlow), func(NodeContext) (any, error) { return nil, nil }); err == nil {
		t.Fatal("自我提升应拒绝构建")
	}
}

// TestValidateExposeLinks 校验 API：悬空 / 类型 / 循环提升一次列全（后端画布
// 校验路径与前端 link-check 同一套规则）。
func TestValidateExposeLinks(t *testing.T) {
	flow := `{"layoutV":81,"nodes":[
		{"id":"box","type":"group","position":{"x":0,"y":0},"data":{"title":"组","children":["inner"],
			"exposed":[{"id":"e1","type":"string","value":"x","src":{"node":"inner","param":"value"}}]}},
		{"id":"inner","type":"function","position":{"x":1,"y":0},"data":{
			"node":{"id":"constant.go#Constant","name":"Constant","params":[{"name":"value","type":"int","hasDefault":true,"defaultText":"1"}]},
			"values":{"value":{"$expose":"gone"}},"parent":"box"}}
	]}`
	issues, err := ValidateExposeLinks([]byte(flow))
	if err != nil {
		t.Fatalf("ValidateExposeLinks: %v", err)
	}
	kinds := map[string]int{}
	for _, is := range issues {
		kinds[is.Kind]++
	}
	if kinds["dangling"] != 1 {
		t.Fatalf("应报 1 条悬空: %+v", issues)
	}
	if _, err := ValidateExposeLinks([]byte("{")); err == nil {
		t.Fatal("坏 JSON 应报错")
	}
	// 合法画布：空清单。
	ok := exposeFlow(groupContainer(`[{"id":"e1","type":"string","value":"300"}]`), `{"value":{"$expose":"e1"}}`)
	issues, err = ValidateExposeLinks([]byte(ok))
	if err != nil {
		t.Fatalf("ValidateExposeLinks(ok): %v", err)
	}
	if len(issues) != 0 {
		t.Fatalf("合法画布不该有问题: %+v", issues)
	}
}
