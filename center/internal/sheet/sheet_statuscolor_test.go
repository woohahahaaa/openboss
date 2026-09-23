package sheet

import "testing"

// 状态颜色兜底：所有内置状态转换都让 StateColor 跟随状态（画布显式写入
// 仍是主路径，这些兜底保证不走画布写节点的路径颜色也准确）。
func TestStateColorSyncsWithState(t *testing.T) {
	s := &Sheet{index: map[string]*Node{}}
	s.nowFn = func() int64 { return 1000 }
	mk := func() { s.EnsureFor("opencode", "S1", nil, 1000) }
	get := func() *Node { return s.index["S1"] }

	// 新建节点默认 running → green
	mk()
	if get().StateColor != "green" {
		t.Fatalf("new node color=%q want green", get().StateColor)
	}
	// Stop → orange
	s.Stop("S1", 2000)
	if get().State != StateStopped || get().StateColor != "orange" {
		t.Fatalf("stop: state=%q color=%q want stopped/orange", get().State, get().StateColor)
	}
	// MarkRemindFailed → orange
	s.MarkRemindFailed("S1", 3000)
	if get().StateColor != "orange" {
		t.Fatalf("remind_failed color=%q want orange", get().StateColor)
	}
	// MarkSick → red
	s.MarkSick("S1", 4000)
	if get().StateColor != "red" {
		t.Fatalf("sick color=%q want red", get().StateColor)
	}
	// Revive → green
	s.Revive("S1")
	if get().State != StateRunning || get().StateColor != "green" {
		t.Fatalf("revive: state=%q color=%q want running/green", get().State, get().StateColor)
	}
	// MarkArchived → gray
	s.MarkArchived("S1")
	if get().StateColor != "gray" {
		t.Fatalf("archived color=%q want gray", get().StateColor)
	}
	// MarkDeleted → gray
	s.MarkDeleted("S1")
	if get().StateColor != "gray" {
		t.Fatalf("deleted color=%q want gray", get().StateColor)
	}
	// MarkPollError → gray
	s.index["S1"] = &Node{SessionID: "S1", State: StateRunning}
	s.MarkInactivityError("S1")
	if get().State != StateError || get().StateColor != "gray" {
		t.Fatalf("error: state=%q color=%q want error/gray", get().State, get().StateColor)
	}
	// 成功 poll 复活 error → green
	s.MarkPollResult("S1", "ok", true, 5000)
	if get().State != StateRunning || get().StateColor != "green" {
		t.Fatalf("poll-ok revive: state=%q color=%q want running/green", get().State, get().StateColor)
	}
}

// 缺失 State 的历史数据按终止标志推导，并补上对应颜色。
func TestDeriveStateFromFlags(t *testing.T) {
	cases := []struct {
		name  string
		n     *Node
		want  string
		color string
	}{
		{"stopped", &Node{StoppedAt: 10}, StateStopped, "orange"},
		{"sick", &Node{SickAt: 10}, StateSick, "red"},
		{"archived", &Node{MissingAt: 10, LastQueryStatus: "archived"}, StateArchived, "gray"},
		{"deleted", &Node{MissingAt: 10, LastQueryStatus: "not_found"}, StateDeleted, "gray"},
		{"running", &Node{}, StateRunning, "green"},
	}
	for _, c := range cases {
		node := c.n
		node.State = deriveStateFromFlags(node)
		syncStatusColorLocked(node)
		if node.State != c.want || node.StateColor != c.color {
			t.Fatalf("%s: state=%q color=%q want %q/%q", c.name, node.State, node.StateColor, c.want, c.color)
		}
	}
}
