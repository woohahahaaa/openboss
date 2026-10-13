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

// TestScanUIWidgets 钉住 @ui widgets：参数控件形态覆盖（参数名 → 形态）随
// 扫描输出下发，前端按它选控件、缺省回落类型推导（不再按节点名/参数名特判）。
func TestScanUIWidgets(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "widgets.go", `package nodedemo

// Demo 演示。
// @ui {
//   "name": "Demo",
//   "description": "演示。",
//   "params": [
//     {"name":"periodSeconds","type":"int","hasDefault":true,"defaultText":"30","role":"config","help":"周期"},
//     {"name":"label","type":"string","hasDefault":false,"defaultText":"","role":"config"}
//   ],
//   "widgets": {"periodSeconds": "digits", "label": "text"}
// }
func Demo(periodSeconds int, label string) {}
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want 1 node, got %d", res.NodeCount)
	}
	n := res.Nodes[0]
	if n.Widgets["periodSeconds"] != "digits" || n.Widgets["label"] != "text" {
		t.Fatalf("widgets = %+v", n.Widgets)
	}
	// 没声明的字段保持空：扫描 JSON 里不出现 widgets/parts 键（omitempty）。
	if n.Parts != nil {
		t.Fatalf("未声明 parts 时应为空: %+v", n.Parts)
	}
}

// TestScanUIParts 钉住 @ui parts：特殊区块声明（kind/title/接管参数）随扫描
// 输出下发，前端按 kind 挂控制器、按 params 把接管参数移出通用输入/配置区。
func TestScanUIParts(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "parts.go", `package nodedemo

// Demo 演示。
// @ui {
//   "name": "Demo",
//   "description": "演示。",
//   "params": [
//     {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游"},
//     {"name":"rules","type":"string","hasDefault":false,"defaultText":"","role":"config","help":"规则"}
//   ],
//   "parts": [
//     {"kind":"condition-rules","title":"规则","params":["rules"]}
//   ]
// }
func Demo(data map[string]any, rules string) {}
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want 1 node, got %d", res.NodeCount)
	}
	n := res.Nodes[0]
	if len(n.Parts) != 1 {
		t.Fatalf("parts = %+v", n.Parts)
	}
	p := n.Parts[0]
	if p.Kind != "condition-rules" || p.Title != "规则" || !reflect.DeepEqual(p.Params, []string{"rules"}) {
		t.Fatalf("parts[0] = %+v", p)
	}
}

// TestScanUIPromote 钉住 @ui promote：参数名数组落到参数对象的 promote=true
// 上（容器面板只列 promoted 参数，见前端 derivedParamsOf）；未声明的参数不带
// 标记（扫描 JSON 里 omitempty 不出现 promote 键）。
func TestScanUIPromote(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "promote.go", `package nodedemo

// Demo 演示。
// @ui {
//   "name": "Demo",
//   "description": "演示。",
//   "params": [
//     {"name":"states","type":"string","hasDefault":true,"defaultText":"active","role":"config","help":"状态清单"},
//     {"name":"field","type":"string","hasDefault":true,"defaultText":"State","role":"config","help":"字段"}
//   ],
//   "promote": ["states"]
// }
func Demo(states string, field string) {}
`)
	res, err := Scan(dir, "")
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if res.NodeCount != 1 {
		t.Fatalf("want 1 node, got %d", res.NodeCount)
	}
	n := res.Nodes[0]
	if len(n.Params) != 2 {
		t.Fatalf("params = %+v", n.Params)
	}
	if !n.Params[0].Promote || n.Params[1].Promote {
		t.Fatalf("promote 标记应只落在 states 上: %+v", n.Params)
	}
	b, err := json.Marshal(n.Params[0])
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if !strings.Contains(string(b), `"promote":true`) {
		t.Fatalf("states 参数 JSON 应带 promote:true: %s", b)
	}
	b2, err := json.Marshal(n.Params[1])
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(b2), "promote") {
		t.Fatalf("未声明参数不应带 promote: %s", b2)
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
		{"widgets 键不在签名", `{"widgets": {"ghost": "text"}}`, "不在函数签名里"},
		{"widgets 值非法", `{"widgets": {"a": "multiselect"}}`, "不合法"},
		{"widgets 类型不符", `{"widgets": 5}`, "JSON 不合法"},
		{"parts kind 非法", `{"parts": [{"kind": "nope", "title": "x"}]}`, "不合法"},
		{"parts 缺 kind", `{"parts": [{"title": "x"}]}`, "缺少 kind"},
		{"parts 缺 title", `{"parts": [{"kind": "condition-rules"}]}`, "缺少 title"},
		{"parts kind 重复", `{"parts": [{"kind":"condition-rules","title":"x"},{"kind":"condition-rules","title":"y"}]}`, "重复"},
		{"parts 参数不在签名", `{"parts": [{"kind":"condition-rules","title":"规则","params":["ghost"]}]}`, "不在函数签名里"},
		{"parts 参数重复", `{"parts": [{"kind":"condition-rules","title":"规则","params":["a","a"]}]}`, "重复"},
		{"parts 参数被两区块接管", `{"parts": [{"kind":"condition-rules","title":"x","params":["a"]},{"kind":"remind-source","title":"y","params":["a"]}]}`, "接管"},
		{"parts 类型不符", `{"parts": "x"}`, "JSON 不合法"},
		{"promote 类型不符", `{"promote": "a"}`, "JSON 不合法"},
		{"promote 参数不在签名", `{"params": [{"name": "a"}], "promote": ["ghost"]}`, "不在函数签名里"},
		{"promote 参数不在 params", `{"promote": ["a"]}`, "不在 params 里"},
		{"promote 参数重复", `{"params": [{"name": "a"}], "promote": ["a", "a"]}`, "重复"},
		{"promote 参数名为空", `{"params": [{"name": "a"}], "promote": [""]}`, "不能为空"},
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

// TestScanNodelogicNodesByteIdentical 钉住整个 nodelogic 目录的扫描输出：全部
// 15 个节点逐字节 golden（golden 取自当前 @ui 权威的输出，路径按 ../nodelogic
// 扫描根归一化）。@ui 迁移时代产出与注解推导逐字节一致；@ui widgets/parts
// 落地时有意更新过（Condition / Session Sheet / Send Reminder 增 parts、
// Trigger: Timer 增 widgets，另清理了若干历史拼接简介）；@ui promote 落地时
// 只有 Child Check 的 states 带 promote 标记（Constant 的 value 曾一并上浮，
// 用户判定画蛇添足后撤掉）；@ui 新 UI 模型落地时 Session Sheet 增 layout
// （createValues 带 showIf：仅 createIfMissing 打开时出现）、Delay 增 layout
// （纯视图示范，引擎零改动）；@ui layout 铺开批补其余 12 个函数节点的 layout
// （Send Reminder 的 remind-source parts 改写成来源 dropdown + 文案 showIf 行、
// Trigger: Timer 的 widgets digits 改写成 number 组件，两处旧字段一并撤掉；
// Condition 的 layout 由试点批另行落地）——此后多一个、少一个、改一个字节都
// 报错，防止再次漂移。
func TestScanNodelogicNodesByteIdentical(t *testing.T) {
	res, err := Scan(filepath.Join("..", "nodelogic"), "")
	if err != nil {
		t.Fatalf("live Scan: %v", err)
	}
	golden := map[string]string{
		"childcheck.go#ChildCheck":         "{\"id\":\"childcheck.go#ChildCheck\",\"name\":\"Child Check\",\"language\":\"go\",\"filePath\":\"childcheck.go\",\"description\":\"ChildCheck：统计这条会话的直接 child 里，有多少个「状态命中给定清单」。节点只负责数数、不做是非判断——下游接一个条件判断（如 数量 \\u003e 0）去分流，判断口径随时可调。直接 child 的发现口径：按包内 sessionID 在活动表里找 parentSessionID 命中的行（agent/host 已给定时按身份三键过滤，缺省从该会话自己的记录补全）；表里找不到孩子（或没有表）时退回包内 childSessionIDs（Session Sheet 读取输出的字段，也是旧 ChildCheck 画布的给法）。旧的 SubsessionCheck / Subsession Check 节点与这里同义——两个节点类型已合并成这一个。状态清单与比对字段都是节点配置（也可「暴露到父级」到所在编组面板上，整组共用一份口径）：清单留空 = 零命中——节点不再自带硬编码回落清单，判断口径完全由画布决定；比对字段默认走状态字段 State。\",\"params\":[{\"name\":\"data\",\"type\":\"map[string]any\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"上游整包 JSON（含 sessionID；身份三键 agent/host 可省）\"},{\"name\":\"states\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"active;waiting\",\"role\":\"config\",\"help\":\"要比对的状态清单（分号分隔多候选，任一命中即算）；留空 = 零命中\",\"promote\":true},{\"name\":\"field\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"State\",\"role\":\"config\",\"help\":\"子会话记录里比对的字段名（支持点路径）\"}],\"layout\":[[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"data\",\"label\":\"上游数据\"}],[{\"component\":\"text\",\"default\":\"active;waiting\",\"key\":\"states\",\"label\":\"状态清单\",\"placeholder\":\"分号分隔多候选，任一命中即算；留空 = 零命中\"}],[{\"component\":\"text\",\"default\":\"State\",\"key\":\"field\",\"label\":\"比对字段\",\"placeholder\":\"子会话记录里的字段名（支持点路径）\"}],[{\"component\":\"output\",\"key\":\"out\",\"label\":\"计数结果\",\"type\":\"JSON\"}]],\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"condition.go#Condition":           "{\"id\":\"condition.go#Condition\",\"name\":\"Condition\",\"language\":\"go\",\"filePath\":\"condition.go\",\"description\":\"Condition：规则逐条匹配，命中即透传整包（否则走 other 出口）。\",\"params\":[{\"name\":\"data\",\"type\":\"map[string]any\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"上游 JSON（如 Session Sheet 记录）\"},{\"name\":\"rules\",\"type\":\"string\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"config\",\"help\":\"JSON 数组 [{\\\"name\\\":\\\"quietReached\\\",\\\"match\\\":\\\"all\\\",\\\"conds\\\":[{\\\"field\\\":\\\"LastActivityAgo\\\",\\\"op\\\":\\\"\\u003e=\\\",\\\"value\\\":\\\"\\\"}]}]；规则按序匹配、首条命中即止；match = all 全部满足 / any 任意满足；条件值可多候选（分号分隔），留空 = 取该行外接输入口的值（卡片上值留空的条件行左边会出现输入口）；操作符支持 \\u003e= \\u003c= \\u003e \\u003c = != contains notContains empty notEmpty\"}],\"parts\":[{\"kind\":\"condition-rules\",\"title\":\"规则\",\"params\":[\"rules\"]}],\"layout\":[[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"data\",\"label\":\"上游数据\"}],{\"key\":\"rules\",\"repeat\":\"branches\"},[{\"component\":\"output\",\"key\":\"other\",\"label\":\"其他\",\"type\":\"JSON\"}]],\"groups\":{\"branches\":{\"addLabel\":\"加一条规则\",\"removable\":true,\"row\":[{\"component\":\"text\",\"key\":\"name\",\"label\":\"分支名\",\"placeholder\":\"quietReached\"},{\"component\":\"dropdown\",\"default\":\"all\",\"key\":\"match\",\"label\":\"组合\",\"options\":[\"all\",\"any\"]},{\"component\":\"text\",\"key\":\"conds.0.field\",\"label\":\"字段\",\"placeholder\":\"LastActivityAgo\"},{\"component\":\"dropdown\",\"default\":\"=\",\"key\":\"conds.0.op\",\"label\":\"操作符\",\"options\":[\"=\",\"!=\",\"\\u003e\",\"\\u003e=\",\"\\u003c\",\"\\u003c=\",\"contains\",\"notContains\",\"between\",\"empty\",\"notEmpty\"]},{\"component\":\"text\",\"key\":\"conds.0.value\",\"label\":\"比较值\",\"placeholder\":\"留空 = 取外接口\"}]}},\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"constant.go#Constant":             "{\"id\":\"constant.go#Constant\",\"name\":\"Constant\",\"language\":\"go\",\"filePath\":\"constant.go\",\"description\":\"Constant：直接填值，作为数据源连到下游节点的外接输入口（每次执行前先求值，不挂在主链上）。\",\"params\":[{\"name\":\"valueType\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"auto\",\"role\":\"config\",\"help\":\"值类型：auto 自动识别 / string 文本 / number 数值 / bool 布尔 / json JSON 对象\",\"enum\":[\"auto\",\"string\",\"number\",\"bool\",\"json\"]},{\"name\":\"value\",\"type\":\"string\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"config\",\"help\":\"值文本\"}],\"layout\":[[{\"component\":\"dropdown\",\"default\":\"auto\",\"key\":\"valueType\",\"label\":\"值类型\",\"options\":[\"auto\",\"string\",\"number\",\"bool\",\"json\"]}],[{\"component\":\"textarea\",\"key\":\"value\",\"label\":\"值文本\",\"placeholder\":\"auto：引号=字符串、裸数字=数值、true/false=布尔；json：填 JSON 对象\",\"rows\":3}],[{\"component\":\"output\",\"key\":\"out\",\"label\":\"常量值\",\"type\":\"JSON\"}]],\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"datatable.go#SessionSheet":        "{\"id\":\"datatable.go#SessionSheet\",\"name\":\"Session Sheet\",\"language\":\"go\",\"filePath\":\"datatable.go\",\"description\":\"SessionSheet：读取 / 写入 / 删除 记录，操作由 op 配置显式选择；旧画布未配置「操作」（空串）时沿用「写入字段是否留空」判断读写。写入值统一从「写入值」输入口来（连常量、值类型 json）：命中与新建用同一份；新建时再合并「新建补充」口（仅新建写入）与定位字段的身份值。读取有 outputMode 两选：first = 按 readFields 逐列输出单条字段值（旧行为）；all = 按 filterField+filterValues 筛出全部命中记录，输出固定为数组（每元素 = 记录字段快照 JSON，形状不可自定义）。\",\"params\":[{\"name\":\"data\",\"type\":\"map[string]any\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"上游整包 JSON（含 matchFields 对应的键）\"},{\"name\":\"matchFields\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"sessionID;agent;host\",\"role\":\"config\",\"help\":\"定位字段，分号分隔多键 AND 全等（agent/host 兼容 agentID/hostID 拼法；其他字段按「记录 sessionID == 包内该字段值」定位，支持点路径，如 item.sessionID），空 = 通配\"},{\"name\":\"op\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"read\",\"role\":\"config\",\"help\":\"read=只读查询 / write=按写入值改写 / delete=按定位条件删整条记录（未命中跳过）\",\"enum\":[\"read\",\"write\",\"delete\"]},{\"name\":\"writeFields\",\"type\":\"string\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"config\",\"help\":\"旧画布逐字段配置：要改写的字段，分号可写多列；留空 = 只读查询\",\"enum\":[\"State\",\"StateColor\",\"SessionName\",\"Model\",\"Project\",\"ParentSessionID\",\"LastValidAt\",\"EndAt\",\"Freezing\",\"ReminderedCount\",\"LastRemindedAt\",\"RemindFailedCount\",\"NotFoundStreak\",\"NotFoundStreakAt\",\"PollErrorStreak\",\"PollErrorStreakAt\",\"QuietSeconds\",\"ProgressPercent\",\"RemainingSeconds\",\"ProgressReportedAt\",\"ProgressRemindedAt\",\"EyeID\"]},{\"name\":\"newValues\",\"type\":\"string\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"config\",\"help\":\"旧画布逐字段配置：写入后的值，与 writeFields 按位置成对\"},{\"name\":\"createIfMissing\",\"type\":\"bool\",\"hasDefault\":true,\"defaultText\":\"false\",\"role\":\"config\",\"help\":\"定位不到记录时按 sessionID/agentType/hostID 新建一条；写入值照常生效，留空 = 只建不改\"},{\"name\":\"createValues\",\"type\":\"string\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"仅新建时额外写入的字段（JSON 对象：字段名 → 值；now/+1/-1 照旧）；与写入值重复时写入值优先\"},{\"name\":\"writeValues\",\"type\":\"string\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"写入值（JSON 对象：字段名 → 值；null = 清空该字段；now = 当前时间；+1 = 自增；-1 = 自减；{字段} = 取上游数据包的值，支持点路径）。命中与新建共用\"}],\"parts\":[{\"kind\":\"sheet-filter\",\"title\":\"筛选字段\",\"params\":[\"matchFields\"]},{\"kind\":\"sheet-mode\",\"title\":\"操作模式\",\"params\":[\"op\"]},{\"kind\":\"sheet-read-fields\",\"title\":\"读取字段\"},{\"kind\":\"sheet-write\",\"title\":\"写入值\",\"params\":[\"writeValues\",\"writeFields\",\"newValues\"]},{\"kind\":\"sheet-create\",\"title\":\"无记录则新建\",\"params\":[\"createIfMissing\",\"createValues\"]}],\"layout\":[[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"data\",\"label\":\"上游数据\"}],[{\"component\":\"dropdown\",\"default\":\"read\",\"key\":\"op\",\"label\":\"操作\",\"options\":[\"read\",\"write\",\"delete\"]}],[{\"component\":\"text\",\"default\":\"sessionID;agent;host\",\"key\":\"matchFields\",\"label\":\"定位字段\",\"placeholder\":\"sessionID;agent;host\"}],[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"writeValues\",\"label\":\"写入值\"}],[{\"component\":\"text\",\"key\":\"writeFields\",\"label\":\"写入字段（旧画布）\",\"placeholder\":\"分号分隔多列；留空 = 只读\"}],[{\"component\":\"text\",\"key\":\"newValues\",\"label\":\"写入值（旧画布）\",\"placeholder\":\"与写入字段按位置成对\"}],[{\"component\":\"switch\",\"default\":false,\"key\":\"createIfMissing\",\"label\":\"定位不到就新建\"}],[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"createValues\",\"label\":\"新建补充\",\"showIf\":{\"equals\":\"true\",\"key\":\"createIfMissing\"}}],[{\"component\":\"output\",\"key\":\"out\",\"label\":\"结果\",\"type\":\"JSON\"}]],\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"delay.go#Delay":                   "{\"id\":\"delay.go#Delay\",\"name\":\"Delay\",\"language\":\"go\",\"filePath\":\"delay.go\",\"description\":\"Delay：把收到的数据包延迟 N 秒再放行给下游（只延迟不重发：下游照常执行一次）。与「定时器」的区别：定时器是无征兆的周期触发；本节点是被数据驱动后的「睡 N 秒再继续」，用于支线里的间隔控制（如 not_found 复查）。等待在引擎内异步进行，不阻塞同链其他分支。\",\"params\":[{\"name\":\"data\",\"type\":\"map[string]any\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"上游整包 JSON（原样透传）\"},{\"name\":\"delaySeconds\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"3\",\"role\":\"config\",\"help\":\"等待秒数（可填小数如 0.5；留空/非法 = 3）\"}],\"layout\":[[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"data\",\"label\":\"上游数据\"}],[{\"component\":\"number\",\"default\":3,\"key\":\"delaySeconds\",\"label\":\"等待秒数\",\"min\":0,\"placeholder\":\"可填小数如 0.5；留空/非法 = 3\"}],[{\"component\":\"output\",\"key\":\"out\",\"label\":\"延迟放行\",\"type\":\"JSON\"}]],\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"executor.go#BossProgress":         "{\"id\":\"executor.go#BossProgress\",\"name\":\"Boss Progress\",\"language\":\"go\",\"filePath\":\"executor.go\",\"description\":\"BossProgress：执行上游传入的 boss_progress 事件（Agent 上报进度）。\",\"params\":[{\"name\":\"data\",\"type\":\"map[string]any\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"上游整包 JSON（sessionID 定位会话；progressPercent 0–100、remainingSeconds 秒）\"}],\"layout\":[[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"data\",\"label\":\"上游数据\"}],[{\"component\":\"output\",\"key\":\"out\",\"label\":\"动作执行结果\",\"type\":\"JSON\"}]],\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"executor.go#BossQuiet":            "{\"id\":\"executor.go#BossQuiet\",\"name\":\"Boss Quiet\",\"language\":\"go\",\"filePath\":\"executor.go\",\"description\":\"BossQuiet：执行上游传入的 boss_quiet 事件（用户 /boss \\u003c分钟\\u003e 或 Agent 设置静默阈值）。\",\"params\":[{\"name\":\"data\",\"type\":\"map[string]any\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"上游整包 JSON（取其中的 sessionID 定位会话；minutes 为静默分钟数）\"}],\"layout\":[[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"data\",\"label\":\"上游数据\"}],[{\"component\":\"output\",\"key\":\"out\",\"label\":\"动作执行结果\",\"type\":\"JSON\"}]],\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"executor.go#SendReminder":         "{\"id\":\"executor.go#SendReminder\",\"name\":\"Send Reminder\",\"language\":\"go\",\"filePath\":\"executor.go\",\"description\":\"SendReminder：给会话发送一条提醒。\",\"params\":[{\"name\":\"data\",\"type\":\"map[string]any\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"上游整包 JSON（取其中的 sessionID 定位会话）\"},{\"name\":\"remindSource\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"manual\",\"role\":\"config\",\"help\":\"提醒正文来源：supervisor = 设置页的监工提示语文案（发送时按会话渲染变量）/ progress = 设置页的进度汇报提示语文案 / manual = 使用下方提醒文案\",\"enum\":[\"supervisor\",\"progress\",\"manual\"]},{\"name\":\"remindText\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"请汇报当前进度\",\"role\":\"config\",\"help\":\"提醒正文（remindSource=manual 时使用）\"}],\"layout\":[[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"data\",\"label\":\"上游数据\"}],[{\"component\":\"dropdown\",\"default\":\"manual\",\"key\":\"remindSource\",\"label\":\"提醒来源\",\"options\":[\"supervisor\",\"progress\",\"manual\"]}],[{\"component\":\"textarea\",\"default\":\"请汇报当前进度\",\"key\":\"remindText\",\"label\":\"提醒文案\",\"placeholder\":\"手填提醒正文；来源选 supervisor / progress 时改用设置页文案\",\"rows\":2,\"showIf\":{\"equals\":\"manual\",\"key\":\"remindSource\"}}],[{\"component\":\"output\",\"key\":\"out\",\"label\":\"动作执行结果\",\"type\":\"JSON\"}]],\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"extract.go#Extract":               "{\"id\":\"extract.go#Extract\",\"name\":\"Extract\",\"language\":\"go\",\"filePath\":\"extract.go\",\"description\":\"Extract：从 JSON 取指定字段值。\",\"params\":[{\"name\":\"data\",\"type\":\"map[string]any\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"上游输出的整包 JSON（如 EyeEvent 的整包消息）\"},{\"name\":\"field\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"eventType\",\"role\":\"config\",\"help\":\"要提取的字段，支持点路径\"},{\"name\":\"defaultValue\",\"type\":\"string\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"config\",\"help\":\"字段不存在时使用的值\"}],\"layout\":[[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"data\",\"label\":\"上游数据\"}],[{\"component\":\"text\",\"default\":\"eventType\",\"key\":\"field\",\"label\":\"提取字段\",\"placeholder\":\"要提取的字段，支持点路径\"}],[{\"component\":\"text\",\"key\":\"defaultValue\",\"label\":\"默认值\",\"placeholder\":\"字段不存在时使用\"}],[{\"component\":\"output\",\"key\":\"out\",\"label\":\"提取结果\",\"type\":\"JSON\"}]],\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"eyequery.go#QueryEye":             "{\"id\":\"eyequery.go#QueryEye\",\"name\":\"Query Eye\",\"language\":\"go\",\"filePath\":\"eyequery.go\",\"description\":\"QueryEye：向 EYE 查询待查会话的存在状态，作为入口2 轮询结果状态机的数据源。输入是一个「会话对象数组」（读取「命中所有」直接输出数组，整包就是数组；也可从整包 map 的 arrayField 字段取）。数组里每个对象用身份三键描述一条会话，有哪些就查哪些；显式空数组 = 零查询（筛选没命中就是查零个）；只有数组字段缺失时才兜底枚举活动表全部会话（画布单独拖本节点时的便利默认）。查询逐条并发发出（单条超时由 runtime 钩子控制），结果按原顺序汇总。\",\"params\":[{\"name\":\"data\",\"type\":\"any\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"上游整包 JSON 或数组（数组直传；map 时读 arrayField 字段）\"},{\"name\":\"arrayField\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"sessions\",\"role\":\"config\",\"help\":\"包内「待查会话对象数组」字段名（支持点路径）；单个对象/单个 ID 字符串 = 只查那一条，显式空数组 = 零查询，字段缺失 = 查活动表里所有会话\"},{\"name\":\"sessionFields\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"sessionID;agent;host\",\"role\":\"config\",\"help\":\"数组对象内三个身份键的字段名，分号分隔（默认预置，可自定义）\"}],\"layout\":[[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"data\",\"label\":\"上游数据\"}],[{\"component\":\"text\",\"default\":\"sessions\",\"key\":\"arrayField\",\"label\":\"数组字段\",\"placeholder\":\"包内「待查会话对象数组」字段名，支持点路径\"}],[{\"component\":\"text\",\"default\":\"sessionID;agent;host\",\"key\":\"sessionFields\",\"label\":\"会话字段\",\"placeholder\":\"数组对象内三个身份键的字段名，分号分隔\"}],[{\"component\":\"output\",\"key\":\"items\",\"label\":\"逐条结果\",\"type\":\"JSON\"}],[{\"component\":\"output\",\"key\":\"all\",\"label\":\"整个结果数组\",\"type\":\"数组\"}]],\"outs\":[{\"name\":\"items\",\"help\":\"逐条结果（数组逐项投递：每元素一包，循环体内判断单条结果用）\"},{\"name\":\"all\",\"help\":\"整个结果数组（数组直传下游，如 Foreach 容器）\"}],\"returnType\":\"[]any\",\"reportsDebug\":false}",
		"jsonmerge.go#JsonMerge":           "{\"id\":\"jsonmerge.go#JsonMerge\",\"name\":\"Json Merge\",\"language\":\"go\",\"filePath\":\"jsonmerge.go\",\"description\":\"JsonMerge：把外接值并进数据包的一个字段——典型用法：常量卡给的状态串并成 State，供下游 Session Sheet 的筛选字段行（值取自数据包）使用。\",\"params\":[{\"name\":\"data\",\"type\":\"map[string]any\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"上游整包 JSON（触发执行）\"},{\"name\":\"field\",\"type\":\"string\",\"hasDefault\":true,\"defaultText\":\"State\",\"role\":\"config\",\"help\":\"并入的字段名（留空 = value）\"},{\"name\":\"value\",\"type\":\"string\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"外接值（通常接常量节点；不触发执行，执行时并入）\"}],\"layout\":[[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"data\",\"label\":\"上游数据\"}],[{\"component\":\"text\",\"default\":\"State\",\"key\":\"field\",\"label\":\"并入字段\",\"placeholder\":\"留空 = value\"}],[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"value\",\"label\":\"外接值\"}],[{\"component\":\"output\",\"key\":\"out\",\"label\":\"合并结果\",\"type\":\"JSON\"}]],\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"subsessioncheck.go#ClearProgress": "{\"id\":\"subsessioncheck.go#ClearProgress\",\"name\":\"Clear Progress\",\"language\":\"go\",\"filePath\":\"subsessioncheck.go\",\"description\":\"ClearProgress：把一条会话的 4 个进度字段全部清零（stop / 100% / 0 秒的收尾动作）。数据包原样透传，供下游子会话判断继续使用。\",\"params\":[{\"name\":\"data\",\"type\":\"map[string]any\",\"hasDefault\":false,\"defaultText\":\"\",\"role\":\"in\",\"help\":\"上游整包 JSON（取 sessionID 定位会话）\"}],\"layout\":[[{\"component\":\"port\",\"dir\":\"in\",\"key\":\"data\",\"label\":\"上游数据\"}],[{\"component\":\"output\",\"key\":\"out\",\"label\":\"结果\",\"type\":\"JSON\"}]],\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"triggerscope.go#EyeEventInfo":     "{\"id\":\"triggerscope.go#EyeEventInfo\",\"name\":\"Eye Event Info\",\"language\":\"go\",\"filePath\":\"triggerscope.go\",\"description\":\"EyeEventInfo：输出本次事件触发运行的上下文包（事件数据包：eventType / sessionID / agent / host / detail 等）。只有 Eye Event 触发器容器内部的这个节点能读到事件包——引擎在容器点火时把事件包作为运行上下文交给它，不塞给其它成员（它们拿到的是空包，按各自语义处理）。\",\"params\":[],\"layout\":[[{\"component\":\"output\",\"key\":\"out\",\"label\":\"事件数据包\",\"type\":\"JSON\"}]],\"returnType\":\"JSON\",\"reportsDebug\":false}",
		"triggerscope.go#TriggerEyeEvent":  "{\"id\":\"triggerscope.go#TriggerEyeEvent\",\"name\":\"Trigger: Eye Event\",\"language\":\"go\",\"filePath\":\"triggerscope.go\",\"description\":\"TriggerEyeEvent 是「Trigger: Eye Event」触发器容器类型：EYE 事件到达时点火运行容器内部的工作流（根成员）。事件数据包作为该次运行的上下文包，交给容器内的 Eye Event Info 节点输出。\",\"params\":[],\"layout\":[[{\"component\":\"h2\",\"key\":\"hint\",\"text\":\"EYE 事件到达时点火；事件数据包交给容器内的 Eye Event Info 节点\"}]],\"returnType\":\"\",\"reportsDebug\":false,\"role\":\"trigger\",\"triggerKind\":\"event\"}",
		"triggerscope.go#TriggerTimer":     "{\"id\":\"triggerscope.go#TriggerTimer\",\"name\":\"Trigger: Timer\",\"language\":\"go\",\"filePath\":\"triggerscope.go\",\"description\":\"TriggerTimer 是「Trigger: Timer」触发器容器类型：按容器自己的周期点火，运行容器内部的工作流（根成员）。周期是容器卡片上的配置（periodSeconds），不是节点参数；点火不给下游任何业务字段（投递即执行信号）。\",\"params\":[{\"name\":\"periodSeconds\",\"type\":\"int\",\"hasDefault\":true,\"defaultText\":\"30\",\"role\":\"config\",\"help\":\"点火周期（秒）\"}],\"layout\":[[{\"component\":\"number\",\"default\":30,\"key\":\"periodSeconds\",\"label\":\"点火周期（秒）\",\"min\":1,\"placeholder\":\"到期自动运行容器内工作流\"}]],\"returnType\":\"\",\"reportsDebug\":false,\"role\":\"trigger\",\"triggerKind\":\"timer\",\"periodParam\":\"periodSeconds\"}",
	}
	got := map[string]string{}
	for _, n := range res.Nodes {
		b, err := json.Marshal(n)
		if err != nil {
			t.Fatalf("marshal %s: %v", n.ID, err)
		}
		got[n.ID] = string(b)
	}
	if len(got) != len(golden) {
		t.Fatalf("扫描节点数 = %d，golden = %d（整目录必须一致）", len(got), len(golden))
	}
	for id, want := range golden {
		g, ok := got[id]
		if !ok {
			t.Fatalf("扫描结果缺少节点 %s", id)
		}
		if g != want {
			t.Fatalf("%s 与取证 JSON 不一致:\n got  = %s\n want = %s", id, g, want)
		}
	}
}
