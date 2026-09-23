package nodelogic

import "strconv"

// 常量 节点：一个真正的数据源节点。在里面选择数据类型（数值/字符串/布尔）
// 并填值，输出整包 {"值": <按类型解析后的值>}，经连线以普通数据流方式
// 送达下游（条件判断 的「比较值」、会话活动表 的「常量值」等输入端口）。
// 规则比较值/表新值留空时就取这个传入值。
//   - @config 数据类型=数值：数值/字符串/布尔（决定填的值如何解析）
//     @options 数据类型=数值|字符串|布尔
//   - @config 常量值=300：常量内容（不要单位、不要分号）
//
// 输出 JSON：值
func 常量(数据类型 string, 常量值 string) map[string]any {
	v := typedValue(数据类型, 常量值)
	return map[string]any{"值": v}
}

// typedValue 按数据类型解析字面量：数值 → float64，布尔 → bool，
// 其余（字符串或未知类型）原样返回。解析失败退回原始字符串。
func typedValue(name, raw string) any {
	switch name {
	case "数值":
		f, err := strconv.ParseFloat(raw, 64)
		if err == nil {
			return f
		}
	case "布尔":
		b, err := strconv.ParseBool(raw)
		if err == nil {
			return b
		}
	}
	return raw
}
