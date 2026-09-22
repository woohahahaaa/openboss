package nodelogic

import (
	"strconv"
	"strings"
)

// 条件分流：按判断字段匹配分路，命中后整包透传。
//   - @in 数据：上游 JSON（如会话活动表记录）
//   - @config 判断字段=State：从数据取哪个字段做比较
//   - @config 分路：值;值=显示名|值=显示名（| 多条、; 多个候选；值可带
//     前缀运算符：>= <= > < = != 包含 不包含 介于a:b；例 >=300=安静达标）
//
// 输出 JSON：命中的路输出整包数据，其余路为空 / 命中路名
func 条件分流(数据 map[string]any, 判断字段 string, 分路 string) map[string]any {
	judgeVal := jsonField(数据, 判断字段)
	out := map[string]any{"通过值": judgeVal, "命中": "其他"}
	rules := parseRules(分路)
	for _, r := range rules {
		out[r.显示名] = nil
	}
	out["其他"] = 数据
	if strings.TrimSpace(judgeVal) == "" {
		return out
	}
	for _, r := range rules {
		for _, raw := range r.原始值 {
			if matchRule(judgeVal, raw) {
				out[r.显示名] = 数据
				out["其他"] = nil
				out["命中"] = r.显示名
				goto done
			}
		}
	}
done:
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
	// 无运算符前缀：精确匹配（= 作分隔符已在 splitRule 处理）。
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

type routeRule struct {
	原始值 []string
	显示名 string
}

// parseRules 解析分路规则。
// 格式：原始值;原始值=显示名|原始值=显示名
// 无 = 时原始值即显示名；无 | 时按 ; 分隔每项一条规则（兼容旧格式）。
// 原始值可带 >=、<=、>、< 数值比较前缀：切分时运算符里的 = 不是分隔符。
func parseRules(raw string) []routeRule {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return []routeRule{{原始值: []string{"是"}, 显示名: "是"}, {原始值: []string{"否"}, 显示名: "否"}}
	}
	var rules []routeRule
	seen := map[string]bool{}
	for _, part := range strings.Split(raw, "|") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		var r routeRule
		rawPart, name := splitRule(part)
		r.显示名 = strings.TrimSpace(name)
		r.原始值 = parseList(rawPart)
		if r.显示名 == "" || seen[r.显示名] {
			continue
		}
		seen[r.显示名] = true
		rules = append(rules, r)
	}
	return rules
}

// splitRule 把一条规则切成 (原始值, 显示名)。带比较前缀时跳过运算符与
// 数值再找分隔符，避免 ">=300=安静达标" 的运算符 = 被误当分隔符。
// 对于 ==、!=、包含 等运算符，= 出现在运算符里时同样不算分隔符。
func splitRule(part string) (raw, name string) {
	for _, op := range knownOps {
		if strings.HasPrefix(part, op.prefix) {
			rest := part[len(op.prefix):]
			// 数值 / 字符串参数可能含 =（如 包含a=b=c），只跳过真正属于
			// 运算符的前缀部分，再找第一个 = 作分隔符。
			if idx := strings.Index(rest, "="); idx >= 0 {
				return part[:len(op.prefix)+idx], rest[idx+1:]
			}
			return part, ""
		}
	}
	if idx := strings.Index(part, "="); idx >= 0 {
		return part[:idx], part[idx+1:]
	}
	return part, ""
}

func parseList(raw string) []string {
	var out []string
	for _, p := range strings.Split(raw, ";") {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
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
