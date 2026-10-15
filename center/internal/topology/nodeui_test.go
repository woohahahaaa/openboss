package topology

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

// demoUI 是抽象示范节点的 @ui（与 shared/node-ui-spec.md 的例子同一份）：
// 输入口 + showIf 行 + 可增删组（含组内 showIf）+ 输出口。
const demoUI = `package nodedemo

// Demo 演示：输入口 + showIf 行 + 可增删组 + 输出口。
// @ui {
//   "name": "Demo",
//   "description": "演示。",
//   "params": [
//     {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游"},
//     {"name":"mode","type":"string","hasDefault":true,"defaultText":"快速","role":"config","help":"模式","enum":["快速","完整"]},
//     {"name":"limit","type":"int","hasDefault":true,"defaultText":"10","role":"config","help":"上限"},
//     {"name":"rows","type":"string","hasDefault":false,"defaultText":"","role":"config","help":"行序列（画布序列化写入）"}
//   ],
//   "layout": [
//     [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//     [{"key":"mode","component":"dropdown","label":"模式","options":["快速","完整"],"default":"快速"}],
//     [{"key":"limit","component":"number","label":"上限","min":0,"max":100,"default":10,"showIf":{"key":"mode","equals":"完整"}}],
//     {"key":"rows","repeat":"branches"},
//     [{"key":"out","component":"output","label":"结果","type":"JSON"}]
//   ],
//   "groups": {
//     "branches": {
//       "row": [
//         {"key":"name","component":"text","label":"分支名"},
//         {"key":"op","component":"dropdown","label":"操作符","options":["=","!="],"default":"="},
//         {"key":"value","component":"port","label":"外接值","dir":"in","showIf":{"key":"op","in":["=","!="]}}
//       ],
//       "addLabel": "加一条规则",
//       "addStart": true,
//       "removable": true
//     }
//   }
// }
func Demo(data map[string]any, mode string, limit int, rows string) map[string]any { return nil }
`

// TestScanUILayoutDemo 钉住新 UI 模型的落地：合法 layout/groups/showIf 通过
// 校验，并随扫描输出原样下发（渲染器只读这份数据）。
func TestScanUILayoutDemo(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "demo.go", demoUI)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want 1 node, got %d", res.NodeCount)
	}
	n := res.Nodes[0]
	if len(n.Layout) != 5 {
		t.Fatalf("layout = %+v", n.Layout)
	}
	// repeat 行：{"key": 目标参数, "repeat": 组名}。
	repeat, ok := n.Layout[3].(map[string]any)
	if !ok || repeat["key"] != "rows" || repeat["repeat"] != "branches" {
		t.Fatalf("layout[3] = %+v", n.Layout[3])
	}
	// 组声明：row 模板 + addLabel + addStart + removable。
	group, ok := n.Groups["branches"].(map[string]any)
	if !ok || group["addLabel"] != "加一条规则" || group["addStart"] != true || group["removable"] != true {
		t.Fatalf("groups.branches = %+v", n.Groups["branches"])
	}
	row, ok := group["row"].([]any)
	if !ok || len(row) != 3 {
		t.Fatalf("groups.branches.row = %+v", group["row"])
	}
	// showIf：元素级条件随元素原样下发（limit ← mode=完整）。
	limit, ok := n.Layout[2].([]any)[0].(map[string]any)
	if !ok {
		t.Fatalf("layout[2] = %+v", n.Layout[2])
	}
	show, ok := limit["showIf"].(map[string]any)
	if !ok || show["key"] != "mode" || show["equals"] != "完整" {
		t.Fatalf("limit.showIf = %+v", limit["showIf"])
	}
	// 扫描 JSON 里 layout/groups 键存在（omitempty 不吞已声明的字段）。
	b, err := json.Marshal(n)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	for _, key := range []string{`"layout":`, `"groups":`} {
		if !strings.Contains(string(b), key) {
			t.Fatalf("扫描 JSON 缺少 %s: %s", key, b)
		}
	}
}

// TestScanUILayoutInvalidErrors 钉住新 UI 模型的硬规则：组件白名单、props
// 白名单与类型、layout 完整性（无未声明/重复/空行）、showIf 引用与运算符、
// 组模板——错一条整个扫描报错，错误带 文件#函数 与原因。
func TestScanUILayoutInvalidErrors(t *testing.T) {
	cases := []struct {
		name string
		ui   string
		want string
	}{
		{
			"component 不在目录",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"widget","label":"x"}]]}`,
			"不在组件目录",
		},
		{
			"多写 prop",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x","widget":"y"}]]}`,
			"不接受 prop",
		},
		{
			"缺必填 prop",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text"}]]}`,
			"缺少必填 prop",
		},
		{
			"必填 prop 为空串",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"  "}]]}`,
			"不能为空",
		},
		{
			"prop 类型不符",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":5}]]}`,
			"必须是字符串",
		},
		{
			"number prop 类型不符",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"number","label":"x","min":"0"}]]}`,
			"必须是数字",
		},
		{
			"options 空数组",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"dropdown","label":"x","options":[]}]]}`,
			"必须是字符串数组",
		},
		{
			"dropdown default 不在 options",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"dropdown","label":"x","options":["p","q"],"default":"z"}]]}`,
			"不在 options 里",
		},
		{
			"number min 大于 max",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"number","label":"x","min":9,"max":1}]]}`,
			"大于 max",
		},
		{
			"align 取值非法",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x","align":"up"}]]}`,
			"left|center|right",
		},
		{
			"align 类型不符",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x","align":1}]]}`,
			"left|center|right",
		},
		{
			"width 取值非法",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x","width":"half"}]]}`,
			"auto|fill",
		},
		{
			"width 不是正数",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x","width":0}]]}`,
			"auto|fill",
		},
		{
			"repeat 行不接受 align",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加"}},"layout":[{"key":"a","repeat":"g","align":"left"}]}`,
			"repeat 行不接受字段",
		},
		{
			"layout 空行",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[]]}`,
			"是空行",
		},
		{
			"元素缺 key",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"component":"text","label":"x"}]]}`,
			"缺少 key",
		},
		{
			"key 重复",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"},{"name":"b","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x"}],[{"key":"a","component":"text","label":"y"}]]}`,
			"重复",
		},
		{
			"元素不是对象",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[5]]}`,
			"不是元素对象",
		},
		{
			"控件 key 不在 params",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"ghost","component":"text","label":"x"}]]}`,
			"不在 params 里",
		},
		{
			"控件 key 是输入参数",
			`{"params":[{"name":"a","role":"in"}],"layout":[[{"key":"a","component":"text","label":"x"}]]}`,
			"不是配置参数",
		},
		{
			"输入口 key 不是输入参数",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"port","label":"x","dir":"in"}]]}`,
			"不是输入参数",
		},
		{
			"port dir 非法",
			`{"params":[{"name":"a","role":"in"}],"layout":[[{"key":"a","component":"port","label":"x","dir":"up"}]]}`,
			"不合法",
		},
		{
			"装饰元素与参数重名",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"h1","text":"标题"}]]}`,
			"与参数重名",
		},
		{
			"repeat 缺 key",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加"}},"layout":[{"repeat":"g"}]}`,
			"缺少 key（组序列化的目标参数名）",
		},
		{
			"repeat 缺组名",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加"}},"layout":[{"key":"a","repeat":""}]}`,
			"缺少 repeat",
		},
		{
			"repeat 目标不在 params",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加"}},"layout":[{"key":"ghost","repeat":"g"}]}`,
			"不在 params 里",
		},
		{
			"repeat 目标不是配置参数",
			`{"params":[{"name":"a","role":"in"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加"}},"layout":[{"key":"a","repeat":"g"}]}`,
			"不是配置参数",
		},
		{
			"repeat 组未声明",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加"}},"layout":[{"key":"a","repeat":"ghost"}]}`,
			"未声明的组",
		},
		{
			"repeat 行字段非法",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加"}},"layout":[{"key":"a","repeat":"g","row":[]}]}`,
			"repeat 行不接受字段",
		},
		{
			"组未被引用",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加"}},"layout":[[{"key":"a","component":"text","label":"x"}]]}`,
			"没有被 layout",
		},
		{
			"组重复引用",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"},{"name":"b","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加"}},"layout":[{"key":"a","repeat":"g"},{"key":"b","repeat":"g"}]}`,
			"被 repeat 2 次",
		},
		{
			"组字段非法",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加","min":1}},"layout":[{"key":"a","repeat":"g"}]}`,
			"不接受字段",
		},
		{
			"组 row 空",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[],"addLabel":"加"}},"layout":[{"key":"a","repeat":"g"}]}`,
			"必须是非空元素数组",
		},
		{
			"组缺 addLabel",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}]}},"layout":[{"key":"a","repeat":"g"}]}`,
			"缺少 addLabel",
		},
		{
			"addStart 类型不符",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加","addStart":"是"}},"layout":[{"key":"a","repeat":"g"}]}`,
			"必须是布尔",
		},
		{
			"组不是对象",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":5},"layout":[{"key":"a","repeat":"g"}]}`,
			"不是对象",
		},
		{
			"组行内不允许 output",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"output","label":"x","type":"JSON"}],"addLabel":"加"}},"layout":[{"key":"a","repeat":"g"}]}`,
			"组行内不允许 output",
		},
		{
			"组行内不允许出口",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"port","label":"x","dir":"out"}],"addLabel":"加"}},"layout":[{"key":"a","repeat":"g"}]}`,
			"组行内不允许出口",
		},
		{
			"组行 showIf 引用不存在",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x","showIf":{"key":"ghost","equals":"1"}}],"addLabel":"加"}},"layout":[{"key":"a","repeat":"g"}]}`,
			"引用的 key",
		},
		{
			"showIf 引用不存在",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"},{"name":"b","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x","showIf":{"key":"ghost","equals":"1"}}],[{"key":"b","component":"text","label":"y"}]]}`,
			"引用的 key",
		},
		{
			"showIf 缺 key",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x","showIf":{"equals":"1"}}]]}`,
			"缺少 key（被引用的元素）",
		},
		{
			"showIf 两个运算符",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"},{"name":"b","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x"}],[{"key":"b","component":"text","label":"y","showIf":{"key":"a","equals":"1","in":["1"]}}]]}`,
			"必须恰好一个运算符",
		},
		{
			"showIf 无运算符",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"},{"name":"b","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x"}],[{"key":"b","component":"text","label":"y","showIf":{"key":"a"}}]]}`,
			"必须恰好一个运算符",
		},
		{
			"showIf 字段非法",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"},{"name":"b","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x"}],[{"key":"b","component":"text","label":"y","showIf":{"key":"a","eq":"1"}}]]}`,
			"不接受字段",
		},
		{
			"showIf in 空数组",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"},{"name":"b","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x"}],[{"key":"b","component":"text","label":"y","showIf":{"key":"a","in":[]}}]]}`,
			"必须是非空字符串数组",
		},
		{
			"showIf equals 类型不符",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"},{"name":"b","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x"}],[{"key":"b","component":"text","label":"y","showIf":{"key":"a","equals":1}}]]}`,
			"必须是字符串",
		},
		{
			"output key 不在 outs 里",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"outs":[{"name":"hit"}],"layout":[[{"key":"a","component":"text","label":"x"}],[{"key":"miss","component":"output","label":"x","type":"JSON"}]]}`,
			"不在 @ui outs 里",
		},
		{
			"声明出口未覆盖",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"outs":[{"name":"hit"},{"name":"miss"}],"layout":[[{"key":"a","component":"text","label":"x"}],[{"key":"hit","component":"output","label":"x","type":"JSON"}]]}`,
			"缺少出口",
		},
		{
			"layout 缺少参数",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"},{"name":"b","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[[{"key":"a","component":"text","label":"x"}]]}`,
			"缺少参数",
		},
		{
			"layout 类型不符",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":5}`,
			"JSON 不合法",
		},
		{
			"groups 类型不符",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":5}`,
			"JSON 不合法",
		},
		{
			"groups 缺 layout",
			`{"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"addLabel":"加"}}}`,
			"缺少 layout",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			write(t, dir, "bad.go", "package nodedemo\n\n// Demo 演示。\n// @ui "+tc.ui+"\nfunc Demo(a string, b string) {}\n")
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

// TestScanUILayoutConditionCase 钉住规范 §8 案例①：条件节点的 layout/groups
// （repeat 目标 rules、无 outs 时出口 key 自由、行内自由字段）是合法输入——
// 它是 Go 节点零改动的迁移目标。
func TestScanUILayoutConditionCase(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "condition.go", `package nodedemo

// Condition：规则逐条匹配，命中即透传整包（否则走 other 出口）。
// @ui {
//   "name": "Condition",
//   "description": "Condition：规则逐条匹配，命中即透传整包（否则走 other 出口）。",
//   "params": [
//     {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游 JSON"},
//     {"name":"rules","type":"string","hasDefault":false,"defaultText":"","role":"config","help":"规则"}
//   ],
//   "layout": [
//     [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//     {"key":"rules","repeat":"branches"},
//     [{"key":"other","component":"output","label":"其他","type":"JSON"}]
//   ],
//   "groups": {
//     "branches": {
//       "row": [
//         {"key":"name","component":"text","label":"分支名","placeholder":"quietReached"},
//         {"key":"match","component":"dropdown","label":"组合","options":["all","any"],"default":"all"},
//         {"key":"field","component":"text","label":"字段","placeholder":"LastActivityAgo"},
//         {"key":"op","component":"dropdown","label":"操作符","options":["=","!=",">",">=","<","<=","contains","notContains","empty","notEmpty"],"default":"="},
//         {"key":"value","component":"text","label":"比较值","placeholder":"留空 = 取外接口"}
//       ],
//       "addLabel": "加一条规则",
//       "removable": true
//     }
//   }
// }
func Condition(data map[string]any, rules string) map[string]any { return nil }
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want 1 node, got %d", res.NodeCount)
	}
}

// TestScanUILayoutAlignWidth 钉住行内排列字段（align / width，规范 §3.1）：
// 所有组件都允许这两个可选 prop，合法值随扫描输出原样下发；不写的元素 JSON
// 里不出现这两个键（渲染器按「不写 = 现状」回落）。组行模板里的元素同样允许。
func TestScanUILayoutAlignWidth(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "align.go", `package nodedemo

// Demo 演示。
// @ui {
//   "name": "Demo",
//   "description": "演示。",
//   "params": [
//     {"name":"a","type":"string","hasDefault":true,"defaultText":"1","role":"config","help":"甲"},
//     {"name":"b","type":"string","hasDefault":true,"defaultText":"1","role":"config","help":"乙"},
//     {"name":"rows","type":"string","hasDefault":false,"defaultText":"","role":"config","help":"行序列"}
//   ],
//   "layout": [
//     [{"key":"a","component":"text","label":"甲","width":"fill"}],
//     [{"key":"b","component":"text","label":"乙"}],
//     {"key":"rows","repeat":"g"},
//     [{"key":"out","component":"output","label":"结果","type":"JSON","align":"left","width":96}]
//   ],
//   "groups": {
//     "g": {
//       "row": [
//         {"key":"name","component":"text","label":"名字","align":"center","width":"auto"}
//       ],
//       "addLabel": "加一行"
//     }
//   }
// }
func Demo(a string, b string, rows string) {}
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want 1 node, got %d", res.NodeCount)
	}
	n := res.Nodes[0]
	rowEl := func(row, cell int) map[string]any {
		t.Helper()
		r, ok := n.Layout[row].([]any)
		if !ok || cell >= len(r) {
			t.Fatalf("layout[%d] = %+v", row, n.Layout[row])
		}
		el, ok := r[cell].(map[string]any)
		if !ok {
			t.Fatalf("layout[%d][%d] = %+v", row, cell, r[cell])
		}
		return el
	}
	a := rowEl(0, 0)
	if a["width"] != "fill" {
		t.Fatalf("a.width = %v", a["width"])
	}
	if _, ok := a["align"]; ok {
		t.Fatalf("没写 align 的元素不应出现 align 键: %+v", a)
	}
	b := rowEl(1, 0)
	if _, ok := b["align"]; ok {
		t.Fatalf("没写 align 的元素不应出现 align 键: %+v", b)
	}
	if _, ok := b["width"]; ok {
		t.Fatalf("没写 width 的元素不应出现 width 键: %+v", b)
	}
	out := rowEl(3, 0)
	if out["align"] != "left" || out["width"] != float64(96) {
		t.Fatalf("out = %+v", out)
	}
	group, ok := n.Groups["g"].(map[string]any)
	if !ok {
		t.Fatalf("groups.g = %+v", n.Groups["g"])
	}
	row, ok := group["row"].([]any)
	if !ok || len(row) != 1 {
		t.Fatalf("groups.g.row = %+v", group["row"])
	}
	cell, ok := row[0].(map[string]any)
	if !ok || cell["align"] != "center" || cell["width"] != "auto" {
		t.Fatalf("组行字段 = %+v", row[0])
	}
}

// TestScanUILayoutLines 钉住组行模板的多行写法（groups.lines，规范 §5）：
// lines 与 row 二选一，行内元素跨行进同一作用域（key 唯一、showIf 跨行可见），
// 扫描输出原样下发；row 单行照旧（向后兼容）。
func TestScanUILayoutLines(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "lines.go", `package nodedemo

// Demo 演示。
// @ui {
//   "name": "Demo",
//   "description": "演示。",
//   "params": [
//     {"name":"rows","type":"string","hasDefault":false,"defaultText":"","role":"config","help":"行序列"}
//   ],
//   "layout": [
//     {"key":"rows","repeat":"branches"},
//     [{"key":"out","component":"output","label":"结果","type":"JSON"}]
//   ],
//   "groups": {
//     "branches": {
//       "lines": [
//         [
//           {"key":"name","component":"text","label":"分支名"}
//         ],
//         [
//           {"key":"op","component":"dropdown","label":"操作符","options":["=","!="],"default":"="},
//           {"key":"value","component":"text","label":"比较值","showIf":{"key":"op","in":["=","!="]}}
//         ]
//       ],
//       "addLabel": "加一行"
//     }
//   }
// }
func Demo(rows string) {}
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want 1 node, got %d", res.NodeCount)
	}
	group, ok := res.Nodes[0].Groups["branches"].(map[string]any)
	if !ok {
		t.Fatalf("groups.branches = %+v", res.Nodes[0].Groups["branches"])
	}
	if _, hasRow := group["row"]; hasRow {
		t.Fatalf("lines 写法不应带 row 键: %+v", group)
	}
	lines, ok := group["lines"].([]any)
	if !ok || len(lines) != 2 {
		t.Fatalf("groups.branches.lines = %+v", group["lines"])
	}
	line1, ok := lines[1].([]any)
	if !ok || len(line1) != 2 {
		t.Fatalf("lines[1] = %+v", lines[1])
	}
	value, ok := line1[1].(map[string]any)
	if !ok {
		t.Fatalf("lines[1][1] = %+v", line1[1])
	}
	// showIf 引用同一作用域里另一行的元素 key（跨行可见）。
	show, ok := value["showIf"].(map[string]any)
	if !ok || show["key"] != "op" {
		t.Fatalf("lines 里的 showIf = %+v", value["showIf"])
	}
}

// TestScanUILayoutLinesInvalid 钉住 lines 的硬规则：与 row 二选一（都缺/都写
// 报错）、行必须非空元素数组、跨行的 key 重复照样报错。
func TestScanUILayoutLinesInvalid(t *testing.T) {
	base := `"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[{"key":"a","repeat":"g"}]`
	cases := []struct {
		name string
		ui   string
		want string
	}{
		{
			"row 与 lines 同时写",
			`{` + base + `,"groups":{"g":{"row":[{"key":"x","component":"text","label":"x"}],"lines":[[{"key":"x","component":"text","label":"x"}]],"addLabel":"加"}}}`,
			"恰好给一个行模板",
		},
		{
			"row 与 lines 都没写",
			`{` + base + `,"groups":{"g":{"addLabel":"加"}}}`,
			"恰好给一个行模板",
		},
		{
			"lines 空数组",
			`{` + base + `,"groups":{"g":{"lines":[],"addLabel":"加"}}}`,
			"必须是非空行数组",
		},
		{
			"lines 里空行",
			`{` + base + `,"groups":{"g":{"lines":[[{"key":"x","component":"text","label":"x"}],[]],"addLabel":"加"}}}`,
			"lines[1] 必须是非空元素数组",
		},
		{
			"lines 里行不是数组",
			`{` + base + `,"groups":{"g":{"lines":[{"key":"x","component":"text","label":"x"}],"addLabel":"加"}}}`,
			"lines[0] 必须是非空元素数组",
		},
		{
			"跨行 key 重复",
			`{` + base + `,"groups":{"g":{"lines":[[{"key":"x","component":"text","label":"x"}],[{"key":"x","component":"text","label":"y"}]],"addLabel":"加"}}}`,
			"重复",
		},
		{
			"跨行 showIf 引用不存在",
			`{` + base + `,"groups":{"g":{"lines":[[{"key":"x","component":"text","label":"x","showIf":{"key":"ghost","equals":"1"}}]],"addLabel":"加"}}}`,
			"引用的 key",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			write(t, dir, "bad.go", "package nodedemo\n\n// Demo 演示。\n// @ui "+tc.ui+"\nfunc Demo(a string) {}\n")
			res, err := Scan(dir, "")
			if err == nil {
				t.Fatalf("坏 @ui 必须报错，得到节点 %+v", res)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("错误信息应包含 %q: %v", tc.want, err)
			}
		})
	}
}

// TestScanUIGroupActionLabels 钉住组行按钮的名词声明（rowLabel / itemLabel，
// 规范 §5.1）：可选字段、扫描输出原样下发；写了就必须是非空字符串，未知字段
// 照旧报错（组字段白名单）。
func TestScanUIGroupActionLabels(t *testing.T) {
	base := `"params":[{"name":"a","hasDefault":true,"defaultText":"1","role":"config"}],"layout":[{"key":"a","repeat":"g"}]`
	row := `[{"key":"x","component":"text","label":"x"}]`

	dir := t.TempDir()
	write(t, dir, "labels.go", `package nodedemo

// Demo 演示。
// @ui {
//   "name": "Demo",
//   "description": "演示。",
//   "params": [
//     {"name":"a","type":"string","hasDefault":true,"defaultText":"1","role":"config","help":"序列"}
//   ],
//   "layout": [
//     {"key":"a","repeat":"g"}
//   ],
//   "groups": {
//     "g": {
//       "row": [{"key":"x","component":"text","label":"x"}],
//       "rowLabel": "分支",
//       "itemLabel": "条件",
//       "addLabel": "加一条"
//     }
//   }
// }
func Demo(a string) {}
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	group, ok := res.Nodes[0].Groups["g"].(map[string]any)
	if !ok {
		t.Fatalf("groups.g = %+v", res.Nodes[0].Groups["g"])
	}
	if group["rowLabel"] != "分支" || group["itemLabel"] != "条件" {
		t.Fatalf("rowLabel/itemLabel 应原样下发: %+v", group)
	}

	bad := []struct {
		name string
		ui   string
		want string
	}{
		{
			"rowLabel 空串",
			`{` + base + `,"groups":{"g":{"row":` + row + `,"addLabel":"加","rowLabel":"  "}}}`,
			"rowLabel 必须是非空字符串",
		},
		{
			"itemLabel 不是字符串",
			`{` + base + `,"groups":{"g":{"row":` + row + `,"addLabel":"加","itemLabel":7}}}`,
			"itemLabel 必须是非空字符串",
		},
		{
			"未知组字段照旧报错",
			`{` + base + `,"groups":{"g":{"row":` + row + `,"addLabel":"加","rowLabelX":"x"}}}`,
			"不接受字段",
		},
	}
	for _, tc := range bad {
		t.Run(tc.name, func(t *testing.T) {
			d := t.TempDir()
			write(t, d, "bad.go", "package nodedemo\n\n// Demo 演示。\n// @ui "+tc.ui+"\nfunc Demo(a string) {}\n")
			res, err := Scan(d, "")
			if err == nil {
				t.Fatalf("坏 @ui 必须报错，得到节点 %+v", res)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("错误信息应包含 %q: %v", tc.want, err)
			}
		})
	}
}

// TestScanAllNodesValid 扫全部节点：任何 @ui 校验错误都让测试失败——
// scripts/check.sh 的裁判步骤直接跑它（扫描器就是唯一裁判）。
func TestScanAllNodesValid(t *testing.T) {
	res, err := Scan(filepath.Join("..", "nodelogic"), "")
	if err != nil {
		t.Fatalf("节点扫描校验失败: %v", err)
	}
	if res.NodeCount == 0 {
		t.Fatal("扫描结果为空")
	}
}
