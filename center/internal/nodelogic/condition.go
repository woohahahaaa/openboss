package nodelogic

import (
	"strconv"
	"strings"
)

// 条件分流 按判断字段匹配分路，命中后把数据整包透传下去。
// - @in 数据：上游 JSON（如会话活动表记录）
//   - @config 判断字段=State：从数据取哪个字段做比较
//   - @config 分路=是;否：分路规则，| 分隔多条，= 分隔原始值和显示名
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
			if judgeVal == raw {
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

type routeRule struct {
	原始值 []string
	显示名 string
}

// parseRules 解析分路规则。
// 格式：原始值;原始值=显示名|原始值=显示名
// 无 = 时原始值即显示名；无 | 时按 ; 分隔每项一条规则（兼容旧格式）。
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
		if idx := strings.Index(part, "="); idx >= 0 {
			rawPart := strings.TrimSpace(part[:idx])
			r.显示名 = strings.TrimSpace(part[idx+1:])
			r.原始值 = parseList(rawPart)
		} else {
			r.显示名 = part
			r.原始值 = []string{part}
		}
		if r.显示名 == "" || seen[r.显示名] {
			continue
		}
		seen[r.显示名] = true
		rules = append(rules, r)
	}
	return rules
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
