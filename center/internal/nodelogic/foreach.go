package nodelogic

import (
	"strings"
)

// 逐个处理：通用数组遍历节点——把上游数据包里的任一数组字段拆成逐项数据包。
// 不限于 childSessionIDs：任何数组（或分号串）字段都能遍历；字段名手工输入。
// - @in 数据：上游整包 JSON（须含要遍历的数组字段）
// - @config 数组字段=childSessionIDs：要遍历的数组字段名（支持点路径取嵌套数组；分号串自动切分）
//
// - @out 逐项：数组每个元素发一包（{项, 序号, 上游原字段...}），下游链每项执行一次
// - @out 整包：上游整包直接透传（含数组），供循环外路径使用
//
// 输出 JSON：数组 / 计数 / 上游 / 上游原字段。「上游」是本节点输入包的快照
// （嵌套保存）：逐项包 downstream 再经 Session Sheet 等覆写包字段后，仍能
// 通过 上游.xxx 点路径回溯遍历前的字段值（如 上游.sessionID 取父会话 ID）。
func 逐个处理(数据 map[string]any, 数组字段 string) map[string]any {
	if 数组字段 == "" {
		数组字段 = "childSessionIDs"
	}
	items := arrayField(数据, 数组字段)
	out := map[string]any{}
	for k, v := range 数据 {
		out[k] = v
	}
	// 上游快照：嵌套保存输入包，供逐项链下游经「上游.字段」回溯遍历前的值
	// （例如 上游.sessionID 仍是父会话 ID，包顶 sessionID 可能已被覆写）。
	up := map[string]any{}
	for k, v := range 数据 {
		up[k] = v
	}
	out["上游"] = up
	out["数组字段"] = 数组字段
	out["数组"] = items
	out["计数"] = len(items)
	return out
}

// arrayField 从数据包取数组字段（支持点路径取嵌套数组）：[]any / []string
// 直接用；分号串自动切分；缺失或类型不符返回空数组（不报错，下游逐项口
// 自然不触发）。
func arrayField(数据 map[string]any, 字段 string) []any {
	if 数据 == nil || 字段 == "" {
		return nil
	}
	v, ok := jsonPath(数据, 字段)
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
