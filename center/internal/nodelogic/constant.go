package nodelogic

import (
	"strconv"
	"strings"
)

// 常量：直接填值，引号=字符串，裸数字=数值。
//   - @config 值=：值字面量：20、1.5、"20"（引号=字符串）、true/false，其他原样字符串
//
// 输出 JSON：value
func 常量(值 string) map[string]any {
	return map[string]any{"value": parseConst(值)}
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
