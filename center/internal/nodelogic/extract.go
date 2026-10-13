package nodelogic

import "strings"

// Extract：从 JSON 取指定字段值。
//
// 输出 JSON：value / field
//
//	@ui {
//	  "name": "Extract",
//	  "description": "Extract：从 JSON 取指定字段值。",
//	  "params": [
//	    {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游输出的整包 JSON（如 EyeEvent 的整包消息）"},
//	    {"name":"field","type":"string","hasDefault":true,"defaultText":"eventType","role":"config","help":"要提取的字段，支持点路径"},
//	    {"name":"defaultValue","type":"string","hasDefault":false,"defaultText":"","role":"config","help":"字段不存在时使用的值"}
//	  ],
//	  "layout": [
//	    [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//	    [{"key":"field","component":"text","label":"提取字段","placeholder":"要提取的字段，支持点路径","default":"eventType"}],
//	    [{"key":"defaultValue","component":"text","label":"默认值","placeholder":"字段不存在时使用"}],
//	    [{"key":"out","component":"output","label":"提取结果","type":"JSON"}]
//	  ]
//	}
func Extract(data map[string]any, field string, defaultValue string) map[string]any {
	out := map[string]any{"field": field}
	extract := func(node map[string]any, path string) (any, bool) {
		parts := strings.Split(path, ".")
		cur := node
		for i, p := range parts {
			v, ok := cur[p]
			if !ok {
				return nil, false
			}
			if i == len(parts)-1 {
				return v, true
			}
			next, ok := v.(map[string]any)
			if !ok {
				return nil, false
			}
			cur = next
		}
		return nil, false
	}
	v, ok := extract(data, field)
	if !ok || v == nil {
		out["value"] = defaultValue
		return out
	}
	out["value"] = v
	return out
}
