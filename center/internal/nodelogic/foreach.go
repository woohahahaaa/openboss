package nodelogic

import (
	"strings"
)

// Foreach：通用数组遍历节点——把上游数据直接当作数组逐项分发（数组直传；
// 也可从整包 map 的 arrayField 字段取数组）。输出就是数组本身，由引擎按
// out:items 逐元素投递、out:all 整体透传。
// - @in data：上游整包 JSON 或数组（数组直传；map 时读 arrayField 字段）
// - @config arrayField=childSessionIDs：要遍历的数组字段名（支持点路径取嵌套数组；分号串自动切分）
//
// - @out items：数组每个元素发一包（{item, index, 上游原字段...}），下游链每项执行一次
// - @out all：整个数组透传，供循环外路径使用
//
// 输出数组：数组本身（引擎按 out:items 逐元素拆包）
func Foreach(data any, arrayField string) []any {
	// 数组输入：整包就是数组，直接遍历。
	if arr, ok := data.([]any); ok {
		return arr
	}
	if arr, ok := data.([]string); ok {
		out := make([]any, 0, len(arr))
		for _, s := range arr {
			out = append(out, s)
		}
		return out
	}
	m, _ := data.(map[string]any)
	if arrayField == "" {
		arrayField = "childSessionIDs"
	}
	return fieldItems(m, arrayField)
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
