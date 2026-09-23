package nodelogic

import (
	"encoding/json"
	"strconv"
	"strings"
)

type condRule struct {
	Name  string `json:"name"`
	Field string `json:"field"`
	Op    string `json:"op"`
	Value string `json:"value"`
}

// 条件判断：结构化规则逐条匹配，首条命中后整包透传（未命中走「其他」口）。
// 由原「条件分流」升级：判断字段/分路改为逐规则结构化配置，且操作符右边的
// 比较值支持连一个「常量」节点——规则比较值留空时取「比较值」输入口的数据。
//   - @in 数据：上游 JSON（如 Session Activity Sheet 记录）
//   - @in 比较值：连「常量」节点的值或任何含「值」的数据包（普通数据流）
//   - @config 规则=：JSON 数组 [{"name":"安静达标","field":"LastActivityAgo","op":">=","value":""}]，
//     按序匹配、首条命中即止；value 可多候选（分号分隔），留空 = 用「比较值」
//     输入口的值；操作符支持 >= <= > < = != 包含 不包含 为空 非空
//
// 输出 JSON：每条规则名 → 命中时整包 / 未命中 nil；其他 → 全部未命中时整包
func 条件判断(数据 map[string]any, 规则 string, 比较值 string) map[string]any {
	out := map[string]any{"其他": 数据, "命中": "其他"}
	var rules []condRule
	if err := json.Unmarshal([]byte(规则), &rules); err != nil {
		return out
	}
	for _, r := range rules {
		out[r.Name] = nil
	}
	bound := strings.TrimSpace(比较值)
	for _, r := range rules {
		judge := jsonField(数据, r.Field)
		var matched bool
		switch r.Op {
		case "为空":
			matched = strings.TrimSpace(judge) == ""
		case "非空":
			matched = strings.TrimSpace(judge) != ""
		default:
			rhs := strings.TrimSpace(r.Value)
			if rhs == "" {
				rhs = bound
			}
			if rhs == "" {
				continue
			}
			for _, raw := range strings.Split(rhs, ";") {
				if raw = strings.TrimSpace(raw); raw != "" && matchRule(judge, r.Op+raw) {
					matched = true
					break
				}
			}
		}
		if matched {
			out[r.Name] = 数据
			out["其他"] = nil
			out["命中"] = r.Name
			break
		}
	}
	return out
}

// cmpOp 描述一条比较规则：原始值前缀 + 数值/字符串语义。
type cmpOp struct {
	prefix string // 原始值前缀，如 ">=" "==" "包含"
	kind   string // num | str | contains | notcontains | between | eq | ne
}

// knownOps 运算符清单，按最长优先匹配（先 <= 后 <，== 先于 =）。
var knownOps = []cmpOp{
	{">=", "num"}, {"<=", "num"}, {">", "num"}, {"<", "num"},
	{"==", "eq"}, {"!=", "ne"}, {"=", "eq"},
	{"不包含", "notcontains"}, {"包含", "contains"},
	{"notcontains", "notcontains"}, {"contains", "contains"},
	{"between", "between"}, {"介于", "between"},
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
