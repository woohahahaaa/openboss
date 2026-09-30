package sheet

import "testing"

// StateColor 是独立字段：内置状态转换不再推导颜色，画布写入什么就是什么。
func TestStateColorIsNotDerived(t *testing.T) {
	s := &Sheet{index: map[string]*Node{}}
	s.nowFn = func() int64 { return 1000 }
	s.EnsureFor("opencode", "S1", nil, 1000)
	get := func() *Node { return s.index["S1"] }

	if get().StateColor != "" {
		t.Fatalf("new node color=%q want empty (canvas owns it)", get().StateColor)
	}
	get().StateColor = "#4cc157"
	s.Stop("S1", 2000)
	if get().State != StateStopped || get().StateColor != "#4cc157" {
		t.Fatalf("stop must not touch color: state=%q color=%q", get().State, get().StateColor)
	}
	s.MarkSick("S1", 4000)
	if get().StateColor != "#4cc157" {
		t.Fatalf("sick must not touch color: %q", get().StateColor)
	}
	s.Revive("S1")
	if get().StateColor != "#4cc157" {
		t.Fatalf("revive must not touch color: %q", get().StateColor)
	}
}

// 缺失 State 的历史数据按终结标志推导：有终结时刻按 stopped 兜底，否则 working。
func TestDeriveStateFromFlags(t *testing.T) {
	cases := []struct {
		name string
		n    *Node
		want string
	}{
		{"terminal", &Node{EndAt: 10}, StateStopped},
		{"working", &Node{}, StateWorking},
	}
	for _, c := range cases {
		if got := deriveStateFromFlags(c.n); got != c.want {
			t.Fatalf("%s: state=%q want %q", c.name, got, c.want)
		}
	}
}
