package nodelogic

import (
	"strings"
)

// Foreach：通用数组遍历节点——把上游数据包里的任一数组字段拆成逐项数据包。
// 不限于 childSessionIDs：任何数组（或分号串）字段都能遍历；字段名手工输入。
// - @in data：上游整包 JSON（须含要遍历的数组字段）
// - @config arrayField=childSessionIDs：要遍历的数组字段名（支持点路径取嵌套数组；分号串自动切分）
//
// - @out items：数组每个元素发一包（{item, index, 上游原字段...}），下游链每项执行一次
// - @out all：上游整包直接透传（含数组），供循环外路径使用
//
// 输出 JSON：items / count / 上游原字段
func Foreach(data map[string]any, arrayField string) map[string]any {
	if arrayField == "" {
		arrayField = "childSessionIDs"
	}
	items := fieldItems(data, arrayField)
	out := map[string]any{}
	for k, v := range data {
		out[k] = v
	}
	out["itemField"] = arrayField
	out["items"] = items
	out["count"] = len(items)
	return out
}

// fieldItems 从数据包取数组字段（支持点路径取嵌套数组）：[]any / []string
// 直接用；分号串自动切分；缺失或类型不符返回空数组（不报错，下游逐项口
// 自然不触发）。
func fieldItems(data map[string]any, field string) []any {
	if data == nil || field == "" {
		return nil
	}
	v, ok := jsonPath(data, field)
	if !ok {
		return nil
	}
	switch x := v.(type) {
	case []any:
		return x
	case []string:
		out := make([]any, 0, len(x))
		for _, s := range x {
			out = append(out, s)
		}
		return out
	case string:
		var out []any
		for _, p := range strings.Split(x, ";") {
			if p = strings.TrimSpace(p); p != "" {
				out = append(out, p)
			}
		}
		return out
	default:
		return nil
	}
}

// jsonPath 按点路径从 map 取值：a.b.c 逐层下钻；单段路径等价于直接取键。
func jsonPath(m map[string]any, path string) (any, bool) {
	if m == nil || path == "" {
		return nil, false
	}
	parts := strings.Split(path, ".")
	var cur any = m
	for _, p := range parts {
		cm, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		cur, ok = cm[p]
		if !ok {
			return nil, false
		}
	}
	return cur, true
}
