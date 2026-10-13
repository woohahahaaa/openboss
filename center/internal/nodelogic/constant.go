package nodelogic

import (
	"encoding/json"
	"strconv"
	"strings"
)

// Constant：直接填值，作为数据源连到下游节点的外接输入口（每次执行前先求值，
// 不挂在主链上）。
//
// 输出 JSON：value（值；json 类型为原文，并额外带 values：解析后的对象）
//
//	@ui {
//	  "name": "Constant",
//	  "description": "Constant：直接填值，作为数据源连到下游节点的外接输入口（每次执行前先求值，不挂在主链上）。",
//	  "params": [
//	    {"name":"valueType","type":"string","hasDefault":true,"defaultText":"auto","role":"config","help":"值类型：auto 自动识别 / string 文本 / number 数值 / bool 布尔 / json JSON 对象","enum":["auto","string","number","bool","json"]},
//	    {"name":"value","type":"string","hasDefault":false,"defaultText":"","role":"config","help":"值文本"}
//	  ],
//	  "layout": [
//	    [{"key":"valueType","component":"dropdown","label":"值类型","options":["auto","string","number","bool","json"],"default":"auto"}],
//	    [{"key":"value","component":"textarea","label":"值文本","rows":3,"placeholder":"auto：引号=字符串、裸数字=数值、true/false=布尔；json：填 JSON 对象"}],
//	    [{"key":"out","component":"output","label":"常量值","type":"JSON"}]
//	  ]
//	}
func Constant(valueType string, value string) map[string]any {
	switch strings.TrimSpace(valueType) {
	case "string":
		return map[string]any{"value": value}
	case "number":
		if f, err := strconv.ParseFloat(strings.TrimSpace(value), 64); err == nil {
			return map[string]any{"value": f}
		}
		return map[string]any{"value": strings.TrimSpace(value)}
	case "bool":
		return map[string]any{"value": strings.TrimSpace(value) == "true"}
	case "json":
		raw := strings.TrimSpace(value)
		out := map[string]any{"value": raw}
		var m map[string]any
		if err := json.Unmarshal([]byte(raw), &m); err == nil {
			out["values"] = m
		}
		return out
	default: // auto：引号=字符串，裸数字=数值，true/false=布尔，其余原样字符串
		return map[string]any{"value": parseConst(value)}
	}
}

// constQuotes Constant 字符串的引号对：直引号 + 中文全角引号。
var constQuotes = [][2]string{
	{`"`, `"`}, {`'`, `'`}, {"“", "”"}, {"‘", "’"},
}

// parseConst 解析 Constant 字面量：引号包裹 → 字符串（去掉引号），否则能解析为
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
