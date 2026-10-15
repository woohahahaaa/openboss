package nodelogic

import (
	"encoding/json"
	"strconv"
	"strings"
)

// condItem 是一条条件：字段 + 操作符 + 比较值（值留空时由引擎在运行前填入
// 外接输入口拿到的值）。
type condItem struct {
	Field string `json:"field"`
	Op    string `json:"op"`
	Value string `json:"value"`
}

// condRule 是一条规则：名称（=出口名）+ 条件组合方式（all 全部满足 / any
// 任意满足）+ 条件列表。
type condRule struct {
	Name  string     `json:"name"`
	Match string     `json:"match"`
	Conds []condItem `json:"conds"`
}

// Condition：规则逐条匹配，命中即透传整包（否则走 other 出口）。
//
// 输出 JSON：<规则名> → 命中时整包 / 未命中 nil；matched → 命中的规则名；other → 全部未命中时整包
//
//	@ui {
//	  "name": "Condition",
//	  "description": "Condition：规则逐条匹配，命中即透传整包（否则走 other 出口）。",
//	  "params": [
//	    {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游 JSON（如 Session Sheet 记录）"},
//	    {"name":"rules","type":"string","hasDefault":false,"defaultText":"","role":"config","help":"JSON 数组 [{\"name\":\"quietReached\",\"match\":\"all\",\"conds\":[{\"field\":\"LastActivityAgo\",\"op\":\">=\",\"value\":\"\"}]}]；规则按序匹配、首条命中即止；match = all 全部满足 / any 任意满足；条件值可多候选（分号分隔），留空 = 取该行外接输入口的值（卡片上该条件的「比较值」格出现输入口）；操作符支持 >= <= > < = != contains notContains empty notEmpty"}
//	  ],
//	  "layout": [
//	    [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//	    [{"key":"sepInput","component":"divider"}],
//	    [{"key":"globalTitle","component":"h2","text":"匹配口径"}],
//	    [{"key":"globalHint","component":"h2","text":"规则按序匹配、首条命中即止：命中走该分支出口，全不命中走「其他」；条件值留空时取该行外接输入口。"}],
//	    [{"key":"sepGlobal","component":"divider-weak"}],
//	    [{"key":"rulesTitle","component":"h2","text":"分支规则"}],
//	    {"key":"rules","repeat":"branches"},
//	    [{"key":"sepOut","component":"divider-weak"}],
//	    [{"key":"other","component":"output","label":"其他","type":"JSON"}]
//	  ],
//	  "groups": {
//	    "branches": {
//	      "lines": [
//	        [
//	          {"key":"name","component":"text","label":"分支名","placeholder":"quietReached","width":"fill"},
//	          {"key":"match","component":"dropdown","label":"组合","options":["all","any"],"default":"all","width":96}
//	        ],
//	        [
//	          {"key":"conds.0.field","component":"text","label":"字段","placeholder":"LastActivityAgo","width":"fill"},
//	          {"key":"conds.0.op","component":"dropdown","label":"操作符","options":["=","!=",">",">=","<","<=","contains","notContains","between","empty","notEmpty"],"default":"=","width":96}
//	        ],
//	        [
//	          {"key":"conds.0.value","component":"text","label":"比较值","placeholder":"留空 = 取外接口"}
//	        ]
//	      ],
//	      "rowLabel": "分支",
//	      "itemLabel": "条件",
//	      "addLabel": "加一条规则",
//	      "removable": true
//	    }
//	  }
//	}
func Condition(data map[string]any, rules string) map[string]any {
	out := map[string]any{"other": data, "matched": "other"}
	var parsed []condRule
	if err := json.Unmarshal([]byte(rules), &parsed); err != nil {
		return out
	}
	for _, r := range parsed {
		out[r.Name] = nil
	}
	for _, r := range parsed {
		if ruleMatched(data, r) {
			out[r.Name] = data
			out["other"] = nil
			out["matched"] = r.Name
			break
		}
	}
	return out
}

// ruleMatched 组合规则内的各条件：match=all（默认）要求全部有效条件命中，
// match=any 要求任一有效条件命中；没有任何可评估的条件时视为不命中。
func ruleMatched(data map[string]any, r condRule) bool {
	all := r.Match != "any"
	evaluated := 0
	for _, c := range r.Conds {
		hit, ok := condMatched(data, c)
		if !ok {
			continue // 条件没配全（无字段 / 无值）→ 不参与组合
		}
		evaluated++
		if all && !hit {
			return false
		}
		if !all && hit {
			return true
		}
	}
	return all && evaluated > 0
}

// condMatched 评估单条条件；ok=false 表示该条件当前不可评估（不算命中，
// 也不阻塞其他条件）。
func condMatched(data map[string]any, c condItem) (matched, ok bool) {
	field := strings.TrimSpace(c.Field)
	if field == "" {
		return false, false
	}
	judge := jsonField(data, field)
	switch c.Op {
	case "empty":
		// 按原始值判断（数组/对象等非字符串字段也能判）：nil、空串、空
		// 数组、空 map 都算空，其余非空。
		return isEmptyValue(rawField(data, field)), true
	case "notEmpty":
		return !isEmptyValue(rawField(data, field)), true
	}
	rhs := strings.TrimSpace(c.Value)
	if rhs == "" {
		return false, false
	}
	for _, raw := range strings.Split(rhs, ";") {
		if raw = strings.TrimSpace(raw); raw != "" && matchRule(judge, c.Op+raw) {
			return true, true
		}
	}
	return false, true
}

// cmpOp 描述一条比较规则：原始值前缀 + 数值/字符串语义。
type cmpOp struct {
	prefix string // 原始值前缀，如 ">=" "==" "contains"
	kind   string // num | str | contains | notcontains | between | eq | ne
}

// knownOps 运算符清单，按最长优先匹配（先 <= 后 <，== 先于 =）。
var knownOps = []cmpOp{
	{">=", "num"}, {"<=", "num"}, {">", "num"}, {"<", "num"},
	{"==", "eq"}, {"!=", "ne"}, {"=", "eq"},
	{"notContains", "notcontains"}, {"contains", "contains"},
	{"between", "between"},
	{"!==", "ne"},
}

// matchRule 比较判断值与规则原始值。
func matchRule(judgeVal, raw string) bool {
	raw = strings.TrimSpace(raw)
	judgeVal = strings.TrimSpace(judgeVal)
	for _, op := range knownOps {
		if !strings.HasPrefix(raw, op.prefix) {
			continue
		}
		rest := strings.TrimSpace(raw[len(op.prefix):])
		switch op.kind {
		case "num":
			j, err1 := strconv.ParseFloat(judgeVal, 64)
			b, err2 := strconv.ParseFloat(rest, 64)
			if err1 != nil || err2 != nil {
				return false
			}
			switch op.prefix {
			case ">=":
				return j >= b
			case "<=":
				return j <= b
			case ">":
				return j > b
			case "<":
				return j < b
			}
		case "eq":
			return equav(judgeVal, rest)
		case "ne":
			return !equav(judgeVal, rest)
		case "contains":
			return strings.Contains(judgeVal, rest)
		case "notcontains":
			return !strings.Contains(judgeVal, rest)
		case "between":
			lo, hi, ok := parseBetween(rest)
			if !ok {
				return false
			}
			j, err := strconv.ParseFloat(judgeVal, 64)
			if err != nil {
				return false
			}
			return j >= lo && j <= hi
		}
	}
	// 无操作符前缀 = 全等
	return judgeVal == raw
}

// equav 等于语义：两侧都能解析为数值时按数值比较（1==1.0），否则字符串比较。
func equav(judgeVal, raw string) bool {
	j, err1 := strconv.ParseFloat(judgeVal, 64)
	b, err2 := strconv.ParseFloat(raw, 64)
	if err1 == nil && err2 == nil {
		return j == b
	}
	return judgeVal == raw
}

// parseBetween 解析范围 "lo:hi"（如 300:400）。
func parseBetween(rest string) (lo, hi float64, ok bool) {
	parts := strings.Split(rest, ":")
	if len(parts) != 2 {
		return 0, 0, false
	}
	lo, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	hi, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	if err1 != nil || err2 != nil {
		return 0, 0, false
	}
	return lo, hi, true
}

// jsonField 从 map 里按 key 取字符串值，支持点路径。
func jsonField(m map[string]any, key string) string {
	if m == nil || key == "" {
		return ""
	}
	parts := strings.Split(key, ".")
	cur := m
	for i, p := range parts {
		v, ok := cur[p]
		if !ok {
			return ""
		}
		if i == len(parts)-1 {
			return toStr(v)
		}
		next, ok := v.(map[string]any)
		if !ok {
			return ""
		}
		cur = next
	}
	return ""
}

// rawField 从 map 里按 key 取原始值（不做字符串化），支持点路径。
func rawField(m map[string]any, key string) any {
	if m == nil || key == "" {
		return nil
	}
	parts := strings.Split(key, ".")
	var cur any = m
	for i, p := range parts {
		cm, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		v, ok := cm[p]
		if !ok {
			return nil
		}
		if i == len(parts)-1 {
			return v
		}
		cur = v
	}
	return nil
}

// isEmptyValue 判断任意形态的字段值是否为「空」：nil、空串、空白串、空
// 数组、空 map；其他类型（含 0/false）非空。
func isEmptyValue(v any) bool {
	switch x := v.(type) {
	case nil:
		return true
	case string:
		return strings.TrimSpace(x) == ""
	case []any:
		return len(x) == 0
	case []string:
		return len(x) == 0
	case map[string]any:
		return len(x) == 0
	default:
		return false
	}
}

func toStr(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case bool:
		if x {
			return "true"
		}
		return "false"
	default:
		return ""
	}
}
