package nodelogic

import "strings"

// 提取字段：从 JSON 取指定字段值。
// - @in 数据：上游输出的整包 JSON（如 EYE 活动的整包消息）
//   - @config 字段=事件类型：要提取的字段，支持点路径
//   - @config 默认值=：字段不存在时使用的值
//
// 输出 JSON：value / field
func 提取字段(数据 map[string]any, 字段 string, 默认值 string) map[string]any {
	out := map[string]any{"field": 字段}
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
	v, ok := extract(数据, 字段)
	if !ok || v == nil {
		out["value"] = 默认值
		return out
	}
	out["value"] = v
	return out
}
