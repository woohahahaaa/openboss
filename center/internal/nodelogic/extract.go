package nodelogic

import "strings"

// Extract：从 JSON 取指定字段值。
// - @in data：上游输出的整包 JSON（如 EyeEvent 的整包消息）
//   - @config field=eventType：要提取的字段，支持点路径
//   - @config defaultValue=：字段不存在时使用的值
//
// 输出 JSON：value / field
func Extract(data map[string]any, field string, defaultValue string) map[string]any {
	out := map[string]any{"field": field}
	extract := func(node map[string]any, path string) (any, bool) {
		parts := strings.Split(path, ".")
		cur := node
		for i, p := range parts {
			v, ok := cur[p]
			if !ok {
				return nil, false
			}
			if i == len(parts)-1 {
				return v, true
			}
			next, ok := v.(map[string]any)
			if !ok {
				return nil, false
			}
			cur = next
		}
		return nil, false
	}
	v, ok := extract(data, field)
	if !ok || v == nil {
		out["value"] = defaultValue
		return out
	}
	out["value"] = v
	return out
}
