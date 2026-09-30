package sheet

import "testing"

// stateColor 由 State 单点派生：状态一变就重算，字段永远有值，读侧只认这个
// 字段，不再各自按 State 上色。
func TestStateColorDerivedFromState(t *testing.T) {
	s := &Sheet{index: map[string]*Node{}}
	s.nowFn = func() int64 { return 1000 }
	s.EnsureFor("opencode", "S1", nil, 1000)
	get := func() *Node { return s.index["S1"] }

	if got := get().StateColor; got != colorGreen {
		t.Fatalf("new working node color=%q want %q", got, colorGreen)
	}
	s.Stop("S1", 2000)
	if get().State != StateStopped || get().StateColor != colorOrange {
		t.Fatalf("stop: state=%q color=%q want %q", get().State, get().StateColor, colorOrange)
	}
	s.MarkSick("S1", 4000)
	if get().StateColor != colorRed {
		t.Fatalf("sick (no reminders) color=%q want %q", get().StateColor, colorRed)
	}
	s.Revive("S1")
	if get().StateColor != colorGreen {
		t.Fatalf("revive color=%q want %q", get().StateColor, colorGreen)
	}
	s.MarkRemindFailed("S1", 5000)
	if get().StateColor != colorOrange {
		t.Fatalf("remind_failed color=%q want %q", get().StateColor, colorOrange)
	}
}

// reminding 子态：working 且有提醒次数 → 红；清零后回绿。达上限的 sick
// （remind exhausted）→ 橙。
func TestStateColorRemindingSubstate(t *testing.T) {
	s := &Sheet{index: map[string]*Node{}}
	s.nowFn = func() int64 { return 1000 }
	s.EnsureFor("opencode", "S1", nil, 1000)
	get := func() *Node { return s.index["S1"] }

	s.IncReminderedCount("S1")
	if got := get().StateColor; got != colorRed {
		t.Fatalf("reminding color=%q want %q", got, colorRed)
	}
	s.ResetReminder("S1")
	if got := get().StateColor; got != colorGreen {
		t.Fatalf("after reset color=%q want %q", got, colorGreen)
	}
	get().ReminderedCount = 10
	s.MarkSick("S1", 2000)
	if got := get().StateColor; got != colorOrange {
		t.Fatalf("remind exhausted color=%q want %q", got, colorOrange)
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
