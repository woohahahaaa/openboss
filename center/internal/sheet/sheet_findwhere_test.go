package sheet

import "testing"

func TestFindWhereComposite(t *testing.T) {
	s := &Sheet{index: map[string]*Node{
		"sess-a-1": {SessionID: "S1", Agent: "opencode", HostID: "host-a"},
		"sess-b-1": {SessionID: "S1", Agent: "openclaw", HostID: "host-b"},
		"sess-a-2": {SessionID: "S2", Agent: "opencode", HostID: "host-a"},
	}}
	s.nowFn = func() int64 { return 1000 }
	cases := []struct {
		host, agent, session string
		want                 string
		wantOK               bool
	}{
		{"host-a", "opencode", "S1", "S1", true},           // 精确三键命中 opencode
		{"host-b", "openclaw", "S1", "S1", true},           // 另一 host/agent 的 S1
		{"host-a", "openclaw", "S1", "", false},            // agent 不匹配
		{"host-a", "", "S1", "S1", true},                   // agent 通配
		{"", "opencode", "S2", "S2", true},                 // host 通配
		{"", "", "S1", "S1", true},                         // 仅 session，返回字典序最小
		{"host-x", "", "", "", false},                      // host 无匹配
	}
	for _, c := range cases {
		n, ok := s.FindWhere(c.host, c.agent, c.session)
		if ok != c.wantOK {
			t.Errorf("FindWhere(%q,%q,%q) ok=%v want %v", c.host, c.agent, c.session, ok, c.wantOK)
			continue
		}
		if ok && n.SessionID != c.want {
			t.Errorf("FindWhere(%q,%q,%q) -> %s want %s", c.host, c.agent, c.session, n.SessionID, c.want)
		}
	}
}
