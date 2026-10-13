package sheet

import "testing"

// StateColor 是独立字段：内置状态转换不再推导颜色，画布写入什么就是什么。
func TestStateColorIsNotDerived(t *testing.T) {
	s := &Sheet{index: map[string]*Node{}}
	s.nowFn = func() int64 { return 1000 }
	seedActiveFor(s, "opencode", "S1", nil, 1000)
	get := func() *Node { return s.index["S1"] }

	if get().StateColor != "" {
		t.Fatalf("new node color=%q want empty (canvas owns it)", get().StateColor)
	}
	get().StateColor = "#4cc157"
	stopNode(s, "S1", 2000)
	if get().State != "stopped" || get().StateColor != "#4cc157" {
		t.Fatalf("stop must not touch color: state=%q color=%q", get().State, get().StateColor)
	}
	writeState(s, "S1", "sick", "", 4000, stopFreezeSec)
	if get().StateColor != "#4cc157" {
		t.Fatalf("sick must not touch color: %q", get().StateColor)
	}
}
