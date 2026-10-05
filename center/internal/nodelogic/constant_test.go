package nodelogic

import "testing"

// TestConstantValueTypes：Constant 的值类型预设（auto/string/number/bool/json）。
func TestConstantValueTypes(t *testing.T) {
	cases := []struct {
		name      string
		value     string
		valueType string
		want      any
	}{
		{"auto 数字", "20", "", float64(20)},
		{"auto 引号字符串", `"20"`, "auto", "20"},
		{"auto 布尔", "true", "auto", true},
		{"auto 原样字符串", "working;stopped", "auto", "working;stopped"},
		{"显式 string 保留数字文本", "20", "string", "20"},
		{"显式 number", "1.5", "number", 1.5},
		{"显式 number 坏值回退字符串", "abc", "number", "abc"},
		{"显式 bool", "false", "bool", false},
	}
	for _, c := range cases {
		out := Constant(c.value, c.valueType)
		if out["value"] != c.want {
			t.Errorf("%s: value = %#v, want %#v", c.name, out["value"], c.want)
		}
	}

	// json：value 保留原文，values 是解析后的对象；坏 JSON 只有 value。
	out := Constant(`{"State":"working","QuietSeconds":"120"}`, "json")
	if out["value"] != `{"State":"working","QuietSeconds":"120"}` {
		t.Errorf("json value = %#v", out["value"])
	}
	m, ok := out["values"].(map[string]any)
	if !ok || m["State"] != "working" || m["QuietSeconds"] != "120" {
		t.Errorf("json values = %#v", out["values"])
	}
	if _, ok := Constant("not json", "json")["values"]; ok {
		t.Error("坏 JSON 不应有 values")
	}

	// 旧画布兼容：Constant 不带 valueType 时与旧的 parseConst 行为一致。
	if Constant(`"x"`, "")["value"] != "x" {
		t.Error("无 valueType 时应回退 auto")
	}
}
