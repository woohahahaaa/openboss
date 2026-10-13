package base

import (
	"strings"
	"sync"
	"testing"
)

// exposeTestRunner 记录每个节点执行时看到的参数值（执行期一律字面量）。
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

// exposeFlow 一份最小画布：编组（group）里放一个「常量」节点，它的 value
// 参数带历史提升链接（{"$expose":"e1"}）。entry 是入口节点，把整包投给常量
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

// TestExposeLinkNotResolvedAtRuntime 提升链接的执行期解析已整体移除：存量旧
// 画布里的 {"$expose":"e1"} 不再沿 data.parent 取父容器面板值，也不回落到
// 参数声明默认值——一律按字面量执行（链接形态 = 空串）。缺功能标记的旧画布
// 会在加载时被备份重建，不会带着链接进入执行。
func TestExposeLinkNotResolvedAtRuntime(t *testing.T) {
	r := &exposeTestRunner{}
	SetRuntime(&Runtime{})
	defer SetRuntime(nil)
	flow := exposeFlow(groupContainer(`[{"id":"e1","label":"终态宽限秒数","type":"string","value":"300","src":{"node":"inner","param":"value"}}]`),
		`{"value":{"$expose":"e1"}}`)
	eng, err := NewEngine([]byte(flow), r.run)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if err := eng.Run(map[string]any{"sessionID": "s1"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	// 解析已移除：既不取父容器面板值 300，也不回落声明默认值 DEFAULT。
	if got := r.got("inner", "value"); got != "" {
		t.Fatalf("链接对象不再解析，value 应为空字面量，got %q", got)
	}
}

// TestExposeLinkTypeMismatchFlagged 类型不匹配（告警级）：面板控件的取值域
// 收不住参数声明（例如把枚举参数按数字框暴露）→ 报告问题，但不阻断构建；
// 反过来「声明是文本、面板用数字框」是允许的（画布值是文本）。
func TestExposeLinkTypeMismatchFlagged(t *testing.T) {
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
	eng, err := NewEngine([]byte(flow), func(NodeContext) (any, error) { return nil, nil })
	if err != nil {
		t.Fatalf("类型不匹配只是告警，不该拒绝构建: %v", err)
	}
	issues := eng.LinkIssues()
	if len(issues) != 1 || issues[0].Kind != "type_mismatch" || issues[0].Hard() {
		t.Fatalf("应有一条 type_mismatch 告警: %+v", issues)
	}

	// 文本声明 + 数字面板：允许（旧常量节点的 value 参数就是这么用的）。
	okFlow := exposeFlow(groupContainer(`[{"id":"e1","label":"终态宽限秒数","type":"number","value":"300"}]`),
		`{"value":{"$expose":"e1"}}`)
	engOK, err := NewEngine([]byte(okFlow), func(NodeContext) (any, error) { return nil, nil })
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
// 校验路径的存量旧画布兜底）。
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
