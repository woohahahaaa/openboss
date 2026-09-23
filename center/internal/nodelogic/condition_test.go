package nodelogic

import "testing"

func rulesJSON(t *testing.T, s string) string { return s }

func TestConditionExactMatch(t *testing.T) {
	rules := `[{"name":"运行","field":"State","op":"=","value":"running"},{"name":"停止","field":"State","op":"=","value":"stopped"}]`
	out := 条件判断(map[string]any{"State": "running"}, rules, "")
	if out["命中"] != "运行" {
		t.Fatalf("命中=%v", out["命中"])
	}
	if out["运行"] == nil {
		t.Fatal("运行路应透传数据")
	}
}

func TestConditionNumericThresholds(t *testing.T) {
	rules := `[{"name":"安静达标","field":"V","op":">=","value":"300"}]`
	cases := []struct {
		val   string
		hit   bool
		label string
	}{
		{"300", true, "300 恰好达标"},
		{"301", true, "超过阈值达标"},
		{"299", false, "低于阈值不达标"},
		{"", false, "空值不命中"},
		{"abc", false, "非数值不命中"},
	}
	for _, c := range cases {
		out := 条件判断(map[string]any{"V": c.val}, rules, "")
		if c.hit && out["命中"] == "其他" {
			t.Fatalf("%s: 应命中 (val=%s)", c.label, c.val)
		}
		if !c.hit && out["命中"] != "其他" {
			t.Fatalf("%s: 不应命中 (val=%s)", c.label, c.val)
		}
	}
	// 上限阈值
	rules10 := `[{"name":"达上限","field":"V","op":">=","value":"10"}]`
	if out := 条件判断(map[string]any{"V": "10"}, rules10, ""); out["命中"] != "达上限" {
		t.Fatal("等于上限应命中")
	}
	if out := 条件判断(map[string]any{"V": "9"}, rules10, ""); out["命中"] != "其他" {
		t.Fatal("低于上限不应命中")
	}
}

func TestConditionLessThan(t *testing.T) {
	rules := `[{"name":"未达标","field":"V","op":"<","value":"300"},{"name":"达标","field":"V","op":">=","value":"300"}]`
	if out := 条件判断(map[string]any{"V": "299"}, rules, ""); out["命中"] != "未达标" {
		t.Fatalf("命中=%v 期望 未达标", out["命中"])
	}
	if out := 条件判断(map[string]any{"V": "300"}, rules, ""); out["命中"] != "达标" {
		t.Fatalf("命中=%v 期望 达标", out["命中"])
	}
}

// 多原始值共享一个显示名（分号合并）时，比较前缀与精确值可混用。
func TestConditionMixedRawValues(t *testing.T) {
	rules := `[{"name":"终态","field":"State","op":"=","value":"stopped;remind_failed;sick"},{"name":"运行","field":"State","op":"=","value":"running"}]`
	out := 条件判断(map[string]any{"State": "sick"}, rules, "")
	if out["命中"] != "终态" {
		t.Fatalf("命中=%v 期望 终态", out["命中"])
	}
}

// 比较值留空 → 用绑定的常量节点值（第三参）。
func TestConditionBoundConstant(t *testing.T) {
	rules := `[{"name":"安静达标","field":"V","op":">=","value":""}]`
	if out := 条件判断(map[string]any{"V": "300"}, rules, "300"); out["命中"] != "安静达标" {
		t.Fatalf("绑定常量 300 应命中, got %v", out["命中"])
	}
	if out := 条件判断(map[string]any{"V": "299"}, rules, "300"); out["命中"] != "其他" {
		t.Fatalf("绑定常量 299 不应命中, got %v", out["命中"])
	}
	// 字段显式值优先于绑定常量
	rules2 := `[{"name":"达上限","field":"V","op":">=","value":"10"}]`
	if out := 条件判断(map[string]any{"V": "5"}, rules2, "300"); out["命中"] != "其他" {
		t.Fatalf("显式 10 优先：5 不应命中, got %v", out["命中"])
	}
}

// 为空/非空 操作符：静默阈值待填判断用。
func TestConditionEmptyOp(t *testing.T) {
	rules := `[{"name":"待填","field":"QuietSeconds","op":"为空","value":""}]`
	if out := 条件判断(map[string]any{"QuietSeconds": ""}, rules, ""); out["命中"] != "待填" {
		t.Fatal("空值应为待填")
	}
	if out := 条件判断(map[string]any{"QuietSeconds": float64(300)}, rules, ""); out["命中"] != "其他" {
		t.Fatal("有值不应为待填")
	}
}
