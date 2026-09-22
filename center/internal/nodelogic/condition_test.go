package nodelogic

import "testing"

func TestConditionExactMatch(t *testing.T) {
	out := 条件分流(map[string]any{"State": "running"}, "State", "running=运行|stopped=停止")
	if out["命中"] != "运行" {
		t.Fatalf("命中=%v", out["命中"])
	}
	if out["运行"] == nil {
		t.Fatal("运行路应透传数据")
	}
}

func TestConditionNumericThresholds(t *testing.T) {
	cases := []struct {
		val   string
		rule  string
		hit   bool
		label string
	}{
		{"300", ">=300=安静达标", true, "300 恰好达标"},
		{"301", ">=300=安静达标", true, "超过阈值达标"},
		{"299", ">=300=安静达标", false, "低于阈值不达标"},
		{"10", ">=10=达上限", true, "等于上限"},
		{"9", ">=10=达上限", false, "低于上限"},
		{"600", ">=600=已达间隔", true, "进度间隔"},
		{"", ">=300=安静达标", false, "空值不命中"},
		{"abc", ">=300=安静达标", false, "非数值不命中"},
	}
	for _, c := range cases {
		out := 条件分流(map[string]any{"V": c.val}, "V", c.rule)
		if c.hit && out["命中"] == "其他" {
			t.Fatalf("%s: 应命中 %q (val=%s)", c.label, c.rule, c.val)
		}
		if !c.hit && out["命中"] != "其他" {
			t.Fatalf("%s: 不应命中 %q (val=%s)", c.label, c.rule, c.val)
		}
	}
}

func TestConditionLessThan(t *testing.T) {
	out := 条件分流(map[string]any{"V": "299"}, "V", "<300=未达标|>=300=达标")
	if out["命中"] != "未达标" {
		t.Fatalf("命中=%v 期望 未达标", out["命中"])
	}
	out2 := 条件分流(map[string]any{"V": "300"}, "V", "<300=未达标|>=300=达标")
	if out2["命中"] != "达标" {
		t.Fatalf("命中=%v 期望 达标", out2["命中"])
	}
}

// 多原始值共享一个显示名（分号合并）时，比较前缀与精确值可混用。
func TestConditionMixedRawValues(t *testing.T) {
	out := 条件分流(map[string]any{"State": "sick"}, "State",
		"stopped;remind_failed;sick=终态|running=运行")
	if out["命中"] != "终态" {
		t.Fatalf("命中=%v", out["命中"])
	}
}

func TestMatchRuleFullOps(t *testing.T) {
	cases := []struct {
		judge, raw string
		want       bool
	}{
		{"300", ">=300", true},
		{"299", ">=300", false},
		{"300", "<=100", false},
		{"50", "<50", false},
		{"51", ">50", true},
		{"200", "==200", true},
		{"200.0", "==200", true},
		{"200", "!=200", false},
		{"201", "!=200", true},
		{"running", "==running", true},
		{"running", "!=stop", true},
		{"有新消息", "包含消息", true},
		{"安静了", "包含活跃", false},
		{"有新消息", "不包含安静", true},
		{"有新消息", "不包含消息", false},
		{"350", "介于300:400", true},
		{"299", "介于300:400", false},
		{"401", "介于300:400", false},
		{"300", "介于300:400", true},
		{"400", "介于300:400", true},
		{"abc", ">=300", false},
		{"5", "介于a:b", false},
		{"", "包含x", false},
	}
	for _, c := range cases {
		if got := matchRule(c.judge, c.raw); got != c.want {
			t.Errorf("matchRule(%q,%q)=%v want %v", c.judge, c.raw, got, c.want)
		}
	}
}

func TestSplitRuleFullOps(t *testing.T) {
	cases := []struct {
		part        string
		wantRaw     string
		wantName    string
	}{
		{">=300=安静达标", ">=300", "安静达标"},
		{"介于300:400=中", "介于300:400", "中"},
		{"包含消息=有新消息", "包含消息", "有新消息"},
		{"不包含消息=无消息", "不包含消息", "无消息"},
		{"==200=整二百", "==200", "整二百"},
		{"!=200=非二百", "!=200", "非二百"},
		{"running=运行中", "running", "运行中"},
		{"other=其他", "other", "其他"},
	}
	for _, c := range cases {
		raw, name := splitRule(c.part)
		if raw != c.wantRaw || name != c.wantName {
			t.Errorf("splitRule(%q)=(%q,%q) want (%q,%q)", c.part, raw, name, c.wantRaw, c.wantName)
		}
	}
}

func TestSplitAndMatchRulesFull(t *testing.T) {
	rules := parseRules(">=300=安静达标|介于300:400=中|包含消息=有新消息|running=运行中")
	if len(rules) != 4 {
		t.Fatalf("rules=%d want 4", len(rules))
	}
	data := map[string]any{"State": "running", "Detail": "有新消息来了", "elapsed": 350}
	out := 条件分流(data, "elapsed", ">=300=安静达标|介于300:400=中|包含消息=有新消息|running=运行中")
	if out["命中"] != "安静达标" {
		t.Fatalf("命中=%v want 安静达标（elapsed=350 先命中 >=300，规则按顺序优先）", out["命中"])
	}
	out0 := 条件分流(data, "elapsed", "介于300:400=中|>=300=安静达标")
	if out0["命中"] != "中" {
		t.Fatalf("命中=%v want 中（介于写在前面优先）", out0["命中"])
	}
	out2 := 条件分流(data, "State", ">=300=安静达标|介于300:400=中|包含消息=有新消息|running=运行中")
	if out2["命中"] != "运行中" {
		t.Fatalf("命中=%v want 运行中", out2["命中"])
	}
	out3 := 条件分流(data, "Detail", ">=300=安静达标|介于300:400=中|包含消息=有新消息|running=运行中")
	if out3["命中"] != "有新消息" {
		t.Fatalf("命中=%v want 有新消息", out3["命中"])
	}
}
