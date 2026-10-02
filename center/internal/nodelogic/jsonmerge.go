package nodelogic

import "strings"

// JsonMerge：把外接值并进数据包的一个字段——典型用法：常量卡给的状态串
// 并成 State，供下游 Session Sheet 的筛选字段行（值取自数据包）使用。
// @name Json Merge
// - @in data：上游整包 JSON（触发执行）
// - @in value：外接值（通常接常量节点；不触发执行，执行时并入）
//   - @config field=State：并入的字段名（留空 = value）
//
// 输出 JSON：上游原字段 + <field>（值来自 value 口；值口为空则原样透传）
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
