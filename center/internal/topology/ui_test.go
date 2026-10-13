package topology

import (
	"encoding/json"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// TestScanUIBlockMatchesAnnotationDerivation 钉住 @ui 的「零形状变化」：同一个
// 界面（名称/简介/参数/出口/隐藏）分别用注解和 @ui 声明，扫描输出必须逐字段
// 一致——@ui 是权威，但产出的节点 JSON 与注解推导完全同形。
func TestScanUIBlockMatchesAnnotationDerivation(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "pair.go", `package nodedemo

// 注解节点 用注解声明界面：名称/简介/参数/出口/隐藏全从注解推导。
// @name 注解节点
// @in 会话：改哪个会话
// @config 模式=快速：模式说明
// @options 模式=快速|完整
// @out 命中：命中的记录
// @hidden
func Annotated(会话 string, 模式 string) (map[string]any, error) { return nil, nil }

// @ui {
//   "name": "注解节点",
//   "description": "注解节点 用注解声明界面：名称/简介/参数/出口/隐藏全从注解推导。",
//   "params": [
//     {"name":"会话","type":"string","role":"in","help":"改哪个会话"},
//     {"name":"模式","type":"string","hasDefault":true,"defaultText":"快速","role":"config","help":"模式说明","enum":["快速","完整"]}
//   ],
//   "outs": [{"name":"命中","help":"命中的记录"}],
//   "hidden": true
// }
func UIBlock(会话 string, 模式 string) (map[string]any, error) { return nil, nil }
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	byFunc := map[string]Node{}
	for _, n := range res.Nodes {
		byFunc[strings.TrimPrefix(n.ID, "pair.go#")] = n
	}
	ann, ui := byFunc["Annotated"], byFunc["UIBlock"]
	if ann.Name == "" || ui.Name == "" {
		t.Fatalf("nodes missing: %+v", res.Nodes)
	}
	// 注解侧先按显式期望钉死（防止两边「同样地坏」）。
	if ann.Name != "注解节点" || ann.Description != "注解节点 用注解声明界面：名称/简介/参数/出口/隐藏全从注解推导。" {
		t.Fatalf("注解节点 名称/简介 = %q / %q", ann.Name, ann.Description)
	}
	if len(ann.Params) != 2 || len(ann.Outs) != 1 || !ann.Hidden {
		t.Fatalf("注解节点 参数/出口/隐藏 = %+v / %+v / %v", ann.Params, ann.Outs, ann.Hidden)
	}
	if p := ann.Params[0]; p.Name != "会话" || p.Type != "string" || p.Role != "in" || p.Help != "改哪个会话" {
		t.Fatalf("注解节点 输入口 = %+v", p)
	}
	if p := ann.Params[1]; p.Name != "模式" || p.Type != "string" || !p.HasDefault || p.DefaultText != "快速" ||
		p.Role != "config" || p.Help != "模式说明" || !reflect.DeepEqual(p.Enum, []string{"快速", "完整"}) {
		t.Fatalf("注解节点 配置口 = %+v", p)
	}
	if o := ann.Outs[0]; o.Name != "命中" || o.Help != "命中的记录" {
		t.Fatalf("注解节点 出口 = %+v", o)
	}
	// 两侧除节点 ID（函数名）外必须逐字段一致。
	ann.ID, ui.ID = "", ""
	if !reflect.DeepEqual(ui, ann) {
		t.Fatalf("@ui 与注解推导不一致:\n @ui   = %+v\n 注解  = %+v", ui, ann)
	}
}

// TestScanUIBlockWinsOverAnnotations 钉住 @ui 的权威地位：同一节点同时带
// @name/@config 注解时，界面字段以 @ui 为准（注解全部让位）。
func TestScanUIBlockWinsOverAnnotations(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "wins.go", `package nodedemo

// 旧名 旧简介。
// @name 旧名
// @config 值=旧值：旧说明
// @ui {
//   "name": "新名",
//   "description": "新简介。",
//   "params": [
//     {"name":"值","type":"string","hasDefault":true,"defaultText":"新值","role":"config","help":"新说明"}
//   ]
// }
func Both(值 string) {}
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want 1 node, got %d", res.NodeCount)
	}
	n := res.Nodes[0]
	if n.Name != "新名" || n.Description != "新简介。" {
		t.Fatalf("@ui 应覆盖注解: name=%q description=%q", n.Name, n.Description)
	}
	if len(n.Params) != 1 {
		t.Fatalf("params = %+v", n.Params)
	}
	if p := n.Params[0]; p.DefaultText != "新值" || p.Help != "新说明" || p.Role != "config" {
		t.Fatalf("@ui 参数应覆盖注解: %+v", p)
	}
}

// TestScanUIBlockBracesInsideStrings 钉住 @ui 提取器按字符串感知扫花括号：
// 简介字符串里的 { } 不影响对象边界判定。
func TestScanUIBlockBracesInsideStrings(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "braces.go", `package nodedemo

// Demo 演示。
// @ui {
//   "name": "花括号",
//   "description": "简介里有 { 和 } 两个括号。"
// }
func Demo() {}
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 || res.Nodes[0].Description != "简介里有 { 和 } 两个括号。" {
		t.Fatalf("节点 = %+v", res.Nodes)
	}
}

// TestScanUIBlockInvalidErrors 钉住严格校验：@ui 坏块必须让扫描整体报错
// （带文件名与函数名，不静默回退到注解推导）。
func TestScanUIBlockInvalidErrors(t *testing.T) {
	cases := []struct {
		name string
		ui   string
		want string
	}{
		{"JSON 语法错", `{"name": }`, "JSON 不合法"},
		{"顶层不是对象", `[1, 2]`, "缺少 JSON 对象"},
		{"对象未闭合", `{"name": "x"`, "未闭合"},
		{"未知键", `{"nmae": "x"}`, "JSON 不合法"},
		{"字段类型不符", `{"params": 5}`, "JSON 不合法"},
		{"params 名不在签名", `{"params": [{"name": "ghost"}]}`, "不在函数签名里"},
		{"params 重复", `{"params": [{"name": "a"}, {"name": "a"}]}`, "重复"},
		{"params 缺 name", `{"params": [{"type": "int"}]}`, "缺少 name"},
		{"role 非法", `{"params": [{"name": "a", "role": "out"}]}`, "不合法"},
		{"outs 缺 name", `{"outs": [{"help": "x"}]}`, "缺少 name"},
		{"两个 @ui 块", `{"name": "x"}` + "\n// @ui {\"name\": \"y\"}", "只允许一个"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			write(t, dir, "bad.go", `package nodedemo

// Demo 演示。
// @ui `+tc.ui+`
func Demo(a string) {}
`)
			res, err := Scan(dir, "")
			if err == nil {
				t.Fatalf("坏 @ui 必须报错，得到节点 %+v", res)
			}
			if res != nil {
				t.Fatalf("报错时不应返回结果: %+v", res)
			}
			if !strings.Contains(err.Error(), "bad.go#Demo") || !strings.Contains(err.Error(), "@ui") {
				t.Fatalf("错误信息应带文件#函数与 @ui: %v", err)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("错误信息应包含 %q: %v", tc.want, err)
			}
		})
	}
}

// TestScanUIBlockSampleNodesByteIdentical 钉住两个样板节点的扫描输出与 @ui
// 搬迁前逐字节一致（golden 取自搬迁前的实例扫描 JSON；路径按 ../nodelogic
// 扫描根归一化）。@ui 是权威，产出必须与注解推导时代一模一样。
func TestScanUIBlockSampleNodesByteIdentical(t *testing.T) {
	res, err := Scan(filepath.Join("..", "nodelogic"), "")
	if err != nil {
		t.Fatalf("live Scan: %v", err)
	}
	golden := map[string]string{
		"triggerscope.go#TriggerTimer": `{"id":"triggerscope.go#TriggerTimer","name":"Trigger: Timer","language":"go","filePath":"triggerscope.go","description":"TriggerTimer 是「Trigger: Timer」触发器容器类型：按容器自己的周期点火， 运行容器内部的工作流（根成员）。周期是容器卡片上的配置（periodSeconds）， 不是节点参数；点火不给下游任何业务字段（投递即执行信号）。","params":[{"name":"periodSeconds","type":"int","hasDefault":true,"defaultText":"30","role":"config","help":"点火周期（秒）"}],"returnType":"","reportsDebug":false,"role":"trigger","triggerKind":"timer","periodParam":"periodSeconds"}`,
		"triggerscope.go#EyeEventInfo": `{"id":"triggerscope.go#EyeEventInfo","name":"Eye Event Info","language":"go","filePath":"triggerscope.go","description":"EyeEventInfo：输出本次事件触发运行的上下文包（事件数据包：eventType / sessionID / agent / host / detail 等）。只有 Eye Event 触发器容器内部的 这个节点能读到事件包——引擎在容器点火时把事件包作为运行上下文交给它， 不塞给其它成员（它们拿到的是空包，按各自语义处理）。","params":[],"returnType":"JSON","reportsDebug":false}`,
	}
	found := map[string]bool{}
	for _, n := range res.Nodes {
		want, ok := golden[n.ID]
		if !ok {
			continue
		}
		found[n.ID] = true
		got, err := json.Marshal(n)
		if err != nil {
			t.Fatalf("marshal %s: %v", n.ID, err)
		}
		if string(got) != want {
			t.Fatalf("%s 与取证 JSON 不一致:\n got  = %s\n want = %s", n.ID, got, want)
		}
	}
	for id := range golden {
		if !found[id] {
			t.Fatalf("扫描结果缺少样板节点 %s", id)
		}
	}
}
