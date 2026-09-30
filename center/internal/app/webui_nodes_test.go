package app

import (
	"path/filepath"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
	"github.com/woohahahaaa/wogo/center/internal/topologystore"
)

// TestNodeGatewayMonitoringGate：全局监控关闭时整个节点系统停机——事件链
// 不执行、表不改写；打开后同一条链正常执行。
func TestNodeGatewayMonitoringGate(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetSheet(sh)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetSheet(nil)
	defer base.SetRuntime(nil)

	sh.EnsureNodeForHost("opencode", "h1", "S1", nil)

	st, err := topologystore.LoadFrom(filepath.Join(t.TempDir(), "topology.json"))
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	// 最小可执行画布：Eye Event → Session Sheet（写 State=stopped）。
	st.SetFlow([]byte(`{
		"layoutV": 1,
		"nodes": [
			{"id":"eye","type":"function","data":{"node":{"id":"eye","name":"Eye Event"},"values":{}}},
			{"id":"w","type":"function","data":{"node":{"id":"w","name":"Session Sheet"},"values":{"op":"write","matchFields":"sessionID","writeFields":"State","newValues":"stopped"}}}
		],
		"edges": [
			{"id":"e1","source":"eye","target":"w","sourceHandle":"out","targetHandle":"in:data"}
		]
	}`))

	g := newNodeEngineGateway(st, nil)
	enabled := false
	g.SetEnabled(func() bool { return enabled })

	handled, err := g.run(map[string]any{"sessionID": "S1", "eventType": "user_text_input"})
	if err != nil || !handled {
		t.Fatalf("监控关闭时 run = (%v, %v), want (true, nil)", handled, err)
	}
	if n, ok := sh.Find("S1"); !ok || n.State != sheet.StateWorking {
		t.Fatalf("监控关闭时链仍执行了: state = %q", n.State)
	}

	enabled = true
	if _, err := g.run(map[string]any{"sessionID": "S1", "eventType": "user_text_input"}); err != nil {
		t.Fatalf("run: %v", err)
	}
	if n, ok := sh.Find("S1"); !ok || n.State != sheet.StateStopped {
		t.Fatalf("监控打开时链未执行: state = %q, want %q", n.State, sheet.StateStopped)
	}
}
