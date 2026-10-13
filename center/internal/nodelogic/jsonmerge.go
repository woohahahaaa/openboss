package nodelogic

import "strings"

// JsonMerge：把外接值并进数据包的一个字段——典型用法：常量卡给的状态串
// 并成 State，供下游 Session Sheet 的筛选字段行（值取自数据包）使用。
//
// 输出 JSON：上游原字段 + <field>（值来自 value 口；值口为空则原样透传）
//
//	@ui {
//	  "name": "Json Merge",
//	  "description": "JsonMerge：把外接值并进数据包的一个字段——典型用法：常量卡给的状态串并成 State，供下游 Session Sheet 的筛选字段行（值取自数据包）使用。",
//	  "params": [
//	    {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游整包 JSON（触发执行）"},
//	    {"name":"field","type":"string","hasDefault":true,"defaultText":"State","role":"config","help":"并入的字段名（留空 = value）"},
//	    {"name":"value","type":"string","hasDefault":false,"defaultText":"","role":"in","help":"外接值（通常接常量节点；不触发执行，执行时并入）"}
//	  ],
//	  "layout": [
//	    [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//	    [{"key":"field","component":"text","label":"并入字段","placeholder":"留空 = value","default":"State"}],
//	    [{"key":"value","component":"port","label":"外接值","dir":"in"}],
//	    [{"key":"out","component":"output","label":"合并结果","type":"JSON"}]
//	  ]
//	}
func JsonMerge(data map[string]any, field string, value string) map[string]any {
	out := map[string]any{}
	for k, v := range data {
		out[k] = v
	}
	field = strings.TrimSpace(field)
	if field == "" {
		field = "value"
	}
	if v := strings.TrimSpace(value); v != "" {
		out[field] = v
	}
	return out
}
