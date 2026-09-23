package nodelogic

import (
	"strconv"
	"strings"
)

// 常量 节点：一个真正的数据源节点。直接填一个值，输出整包
// {"值": <解析后的值>}，经连线以普通数据流方式送达下游（条件判断 的
// 「比较值」、Session Activity Sheet 的「常量值」等输入端口）。
// 解析规则：
//   - 带引号 = 字符串："20" → 字符串 20
//   - 裸数字 = 数值：20、1.5 → float64
//   - true / false = 布尔
//   - 其他裸词 = 原样字符串
//   - @config 值=：直接填一个值（如 20 或 "20"）
//
// 输出 JSON：值
func 常量(值 string) map[string]any {
	return map[string]any{"值": parseConst(值)}
}

// constQuotes 常量字符串的引号对：直引号 + 中文全角引号。
var constQuotes = [][2]string{
	{`"`, `"`}, {`'`, `'`}, {"“", "”"}, {"‘", "’"},
}

// parseConst 解析常量字面量：引号包裹 → 字符串（去掉引号），否则能解析为
// 数字 → float64，true/false → bool，其余（含空串）原样字符串。
func parseConst(raw string) any {
	s := strings.TrimSpace(raw)
	for _, q := range constQuotes {
		if len(s) >= len(q[0])+len(q[1]) && strings.HasPrefix(s, q[0]) && strings.HasSuffix(s, q[1]) {
			return s[len(q[0]) : len(s)-len(q[1])]
		}
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil {
		return f
	}
	if s == "true" {
		return true
	}
	if s == "false" {
		return false
	}
	return s
}
