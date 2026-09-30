package nodelogic

import (
	"encoding/json"
	"strings"
)

// JSON：手填一个 JSON 对象，作为数据源连到下游节点的外接输入口（与常量节点
// 同型：每次执行前先求值，不挂在主链上）。新建会话时用它给出要写入的字段。
// @name JSON
//   - @config value：JSON 对象文本，键 = Session Sheet 列名（值为字符串；now = 当前时间）
//
// 输出 JSON：value（原文）+ values（解析后的对象；解析失败时只有 value）
func JSONNode(value string) map[string]any {
	raw := strings.TrimSpace(value)
	out := map[string]any{"value": raw}
	var m map[string]any
	if err := json.Unmarshal([]byte(raw), &m); err == nil {
		out["values"] = m
	}
	return out
}
