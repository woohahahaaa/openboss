package nodelogic

import (
	"strings"
)

// foreachLegacy 是旧「Foreach 函数节点」的引擎兼容路径：面板已退役（只接受
// Foreach 容器），但 topologystore 里可能还存着带该节点的旧画布，引擎照旧
// 分发执行。小写开头，扫描器不收录进面板。
// 语义：上游数据是数组就直接当作待遍历数组；是整包 map 则按 arrayField 取
// 数组字段。返回数组本身，由引擎按 out:items 逐元素投递、out:all 整体透传。
func foreachLegacy(data any, arrayField string) []any {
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
