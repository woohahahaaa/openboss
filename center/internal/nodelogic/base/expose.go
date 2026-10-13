package base

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// ---------------------------------------------------------------------------
// 编组参数提升（Promote / Expose to Parent）——执行期解析已整体移除
// ---------------------------------------------------------------------------
//
// 历史形态：
//
//	容器 data.exposed[]        → 面板上的一条暴露参数（id/label/type/value/…）
//	内部节点 data.values[参数] → {"$expose":"<id>"}（链接对象）
//
// 引擎执行期不再沿 data.parent 解析链接对象：画布参数值一律按字面量执行
// （见 resolveValues / paramText）。可能还带链接的旧画布缺功能标记，会在
// 加载时被备份重建，不会带着链接进入执行。
//
// 本文件只保留链接对象形态的识别与链接完整性校验：画布保存 / 引擎构建时的
// 悬空、类型不匹配与循环提升检查（topologystore 的保存门 + NewEngine 的
// 构建门），用来兜住存量旧画布。

// paramValue 是一个参数值：字面量字符串，或链接对象（{"$expose":"e1"}）。
// 链接对象只为画布校验（悬空 / 类型 / 循环提升）识别，执行期不再解析——
// 取值一律用字面量（链接形态为空串）。
type paramValue struct {
	literal string
	expose  string
}

// UnmarshalJSON 接受两种形态：JSON 字符串（字面量），或 {"$expose":"id"} 的
// 链接对象。其他形态（数字/布尔/对象）原样收成文本，绝不因为一个值形态怪
// 就让整张画布解析失败。
func (v *paramValue) UnmarshalJSON(b []byte) error {
	s := strings.TrimSpace(string(b))
	if s == "" || s == "null" {
		return nil
	}
	if s[0] == '"' {
		var str string
		if err := json.Unmarshal(b, &str); err != nil {
			return err
		}
		v.literal = str
		return nil
	}
	if s[0] == '{' {
		var link struct {
			Expose string `json:"$expose"`
		}
		if err := json.Unmarshal(b, &link); err == nil && strings.TrimSpace(link.Expose) != "" {
			v.expose = strings.TrimSpace(link.Expose)
			return nil
		}
	}
	v.literal = s
	return nil
}

// textValue 是「永远是文本」的 JSON 值：字符串原样，数字/布尔收成文本（与
// 前端控件一致），null 当空串。手改画布把 value 写成数字不该让画布解析失败；
// 把 value 写成对象（如 json 类型的写入值 {"Freezing":"-1"}）时收成其 JSON 文本。
type textValue string

func (t *textValue) UnmarshalJSON(b []byte) error {
	s := strings.TrimSpace(string(b))
	if s == "" || s == "null" {
		*t = ""
		return nil
	}
	if s[0] == '"' {
		var str string
		if err := json.Unmarshal(b, &str); err != nil {
			return err
		}
		*t = textValue(str)
		return nil
	}
	*t = textValue(s)
	return nil
}

func (t textValue) MarshalJSON() ([]byte, error) { return json.Marshal(string(t)) }

// exposedParam 是容器面板上的一条暴露参数（容器 data.exposed[]）。
type exposedParam struct {
	ID      string    `json:"id"`
	Label   string    `json:"label"`
	Type    string    `json:"type"` // 控件类型：string | number | bool | enum | json
	Value   textValue `json:"value"`
	Enum    []string  `json:"enum,omitempty"`
	Help    string    `json:"help,omitempty"`
	Default string    `json:"default,omitempty"`
	// Src 只作溯源与前端「跳转到父级」提示（节点 id + 参数名）。
	Src struct {
		Node  string `json:"node"`
		Param string `json:"param"`
	} `json:"src"`
}

// Label 是暴露项的可读名（面板显示；空名回落到参数名）。
func (p exposedParam) LabelText(param string) string {
	if s := strings.TrimSpace(p.Label); s != "" {
		return s
	}
	if s := strings.TrimSpace(p.Src.Param); s != "" {
		return s
	}
	return param
}

// resolveValues 组装一次节点执行的参数表：一律取字面量（链接对象形态的旧值
// 为空串——执行期不解析提升链接）。返回的表是执行期一次性副本。
func (e *Engine) resolveValues(n flowNode) map[string]string {
	vals := make(map[string]string, len(n.Data.Values))
	for name, v := range n.Data.Values {
		vals[name] = v.literal
	}
	return vals
}

// paramText 取单个参数的字面量值（Timers / timerTriggers / 历史画布探测这类
// 没有执行上下文的读取点用）。
func (e *Engine) paramText(n flowNode, name string) string {
	return n.Data.Values[name].literal
}

// nodeLabel 是暴露参数报错/告警里对端点的人类可读名（编组/容器卡片优先用
// 标题，函数节点用节点名 + 自定义名）。
func nodeLabel(n flowNode) string {
	if s := strings.TrimSpace(n.Data.CustomTitle); s != "" {
		return s
	}
	if n.Type != "function" {
		if s := strings.TrimSpace(n.Data.Title); s != "" {
			return s
		}
		return n.Type
	}
	return n.label()
}

// ---------------------------------------------------------------------------
// 链接完整性校验
// ---------------------------------------------------------------------------

// LinkIssue 是一条链接完整性问题。
type LinkIssue struct {
	NodeID string `json:"nodeId"`
	Node   string `json:"node"`  // 人类可读标签
	Param  string `json:"param"` // 内部节点上的参数名（循环提升时为空）
	Kind   string `json:"kind"`  // dangling | type_mismatch | cycle
	Text   string `json:"text"`
}

// Hard 报告该问题是否为硬错误：硬错误（循环提升）让引擎拒绝构建；悬空 id
// 与类型不匹配只是告警——存量旧画布的残留链接不会再被解析，类型不匹配只
// 影响历史上的控件形态，不该让整张画布的自动化停摆。
func (i LinkIssue) Hard() bool { return i.Kind == "cycle" }

// ValidateExposeLinks 校验一份画布文档里的暴露参数链接，返回问题清单
// （空 = 合法）。解析失败返回 error。
func ValidateExposeLinks(flowJSON []byte) ([]LinkIssue, error) {
	var doc flowDoc
	if err := json.Unmarshal(flowJSON, &doc); err != nil {
		return nil, fmt.Errorf("节点引擎解析画布: %w", err)
	}
	all := map[string]flowNode{}
	for _, n := range doc.Nodes {
		all[n.ID] = n
	}
	return validateExpose(doc, all), nil
}

// validateExpose 是校验规则本体：遍历画布顺序（结果稳定、可测试）。
func validateExpose(doc flowDoc, all map[string]flowNode) []LinkIssue {
	issues := []LinkIssue{}
	e := &Engine{all: all}
	for _, n := range doc.Nodes {
		// ① 悬空 id / ② 类型不匹配：内部节点上的链接。
		names := make([]string, 0, len(n.Data.Values))
		for name := range n.Data.Values {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			v := n.Data.Values[name]
			if v.expose == "" {
				continue
			}
			entry, owner, ok := e.findExposed(n, v.expose)
			if !ok {
				issues = append(issues, LinkIssue{
					NodeID: n.ID, Node: nodeLabel(n), Param: name, Kind: "dangling",
					Text: fmt.Sprintf("节点「%s」的参数 %s 链接到 %s，但没有任何祖先容器暴露这个 id（旧提升链接已失效，执行期不解析、按空值处理）",
						nodeLabel(n), name, v.expose),
				})
				continue
			}
			declared, hasDecl := declaredParam(n, name)
			if hasDecl && entry.Type != "" {
				if want := widgetType(declared); !typeCompatible(want, entry.Type) {
					issues = append(issues, LinkIssue{
						NodeID: n.ID, Node: nodeLabel(n), Param: name, Kind: "type_mismatch",
						Text: fmt.Sprintf("容器「%s」的暴露参数 %s 是 %s 控件，但节点「%s」的参数 %s 是 %s——面板控件收不住这个参数的取值",
							nodeLabel(owner), entry.ID, entry.Type, nodeLabel(n), name, want),
					})
				}
			}
		}
		// ③ 循环提升：把容器的参数暴露给它自己内部的容器（含自指）。
		for i := range n.Data.Exposed {
			entry := n.Data.Exposed[i]
			src := strings.TrimSpace(entry.Src.Node)
			if src == "" {
				continue
			}
			if src == n.ID || isDescendant(all, src, n.ID) {
				issues = append(issues, LinkIssue{
					NodeID: n.ID, Node: nodeLabel(n), Param: entry.ID, Kind: "cycle",
					Text: fmt.Sprintf("容器「%s」的暴露参数 %s 的来源 %s 在它自己内部——把容器的参数提升给它内部的容器会形成循环提升",
						nodeLabel(n), entry.LabelText(entry.Src.Param), src),
				})
			}
		}
	}
	return issues
}

// findExposed 找承载该 id 的祖先容器上的暴露项（沿 data.parent 逐级上溯）。
func (e *Engine) findExposed(n flowNode, id string) (exposedParam, flowNode, bool) {
	seen := map[string]bool{}
	for pid := n.Data.Parent; pid != "" && !seen[pid]; {
		seen[pid] = true
		p, ok := e.all[pid]
		if !ok {
			return exposedParam{}, flowNode{}, false
		}
		for i := range p.Data.Exposed {
			if p.Data.Exposed[i].ID == id {
				return p.Data.Exposed[i], p, true
			}
		}
		pid = p.Data.Parent
	}
	return exposedParam{}, flowNode{}, false
}

// isDescendant 报告 target 是否在 ancestor 的子树里（沿 data.parent 上溯）。
func isDescendant(all map[string]flowNode, ancestor, target string) bool {
	if ancestor == "" || target == "" || ancestor == target {
		return false
	}
	seen := map[string]bool{}
	for pid := target; pid != "" && !seen[pid]; {
		seen[pid] = true
		p, ok := all[pid]
		if !ok {
			return false
		}
		if p.Data.Parent == ancestor {
			return true
		}
		pid = p.Data.Parent
	}
	return false
}

// declaredParam 取节点函数声明的参数（画布落盘时带到 data.node.params[]）。
func declaredParam(n flowNode, name string) (flowParam, bool) {
	for _, p := range n.Data.Node.Params {
		if p.Name == name {
			return p, true
		}
	}
	return flowParam{}, false
}

// typeCompatible 报告「面板暴露项控件类型」能否承载「声明的参数类型」的取值域
// （历史提升机制同一条表）。画布上的值一律是文本，所以 text 面（string）永远
// 能承载；反过来「声明是枚举/布尔/数字/JSON」时，面板控件必须是同一族（或退化
// 成文本框），否则值是收不住的——例如把枚举参数按数字框暴露。
func typeCompatible(declared, exposed string) bool {
	if declared == exposed {
		return true
	}
	switch declared {
	case "string":
		return true
	case "enum":
		return exposed == "string"
	case "bool":
		return exposed == "string" || exposed == "enum"
	case "number":
		return exposed == "string" || exposed == "number" || exposed == "enum"
	case "json":
		return exposed == "string"
	}
	return true
}

// widgetType 把声明的参数类型归成面板控件类型（历史提升机制同一口径）。
func widgetType(p flowParam) string {
	if len(p.Enum) > 0 {
		return "enum"
	}
	t := strings.ToLower(p.Type)
	switch {
	case strings.Contains(t, "bool"):
		return "bool"
	case strings.Contains(t, "int"), strings.Contains(t, "float"), strings.Contains(t, "number"):
		return "number"
	case strings.Contains(t, "map["), strings.Contains(t, "struct{"), t == "json":
		return "json"
	default:
		return "string"
	}
}
