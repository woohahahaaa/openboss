package app

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
	"github.com/woohahahaaa/wogo/center/internal/topologystore"
)

// TestDispatchStateEventNoFlowLogsInsteadOfWriting：画布不可用（还没保存 /
// 解析失败）时，状态事件只有日志、不写状态——状态写入归画布，Go 绝不回退
// 直写。session_deleted 的值观测：行保持 working。
func TestDispatchStateEventNoFlowLogsInsteadOfWriting(t *testing.T) {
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
	// 损坏的画布 = 引擎构建失败 = 没有可用 flow（handled=false）。
	st.SetFlow([]byte("{not json"))

	g := newNodeEngineGateway(st, nil)
	var logs []string
	handled := dispatchStateEvent(g, map[string]any{"sessionID": "S1", "eventType": "session_deleted"},
		func(format string, args ...interface{}) { logs = append(logs, fmt.Sprintf(format, args...)) },
		func(msg string) { t.Fatalf("无画布不应上报引擎错误: %s", msg) })

	if handled {
		t.Fatal("没有可用画布时必须报告未处理")
	}
	// 没有可用画布时没有任何状态写入：行保持创建时的空状态（Go 不再写
	// 默认状态，所以「没写」只能读空）。
	if n, _ := sh.Find("S1"); n.State != "" {
		t.Fatalf("无画布时不得写状态：state=%q, want empty", n.State)
	}
	if len(logs) != 1 || !strings.Contains(logs[0], "session_deleted") || !strings.Contains(logs[0], "画布未保存 flow") {
		t.Fatalf("无画布时应恰好一条「未处理」日志: %v", logs)
	}
}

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
	// 监控关闭时链不执行：行上没有任何画布写入的痕迹（Go 不再给新行写
	// 默认状态，所以这里必须读空，而不是读某个 Go 兜底值）。
	if n, ok := sh.Find("S1"); !ok || n.State != "" {
		t.Fatalf("监控关闭时链仍执行了: state = %q", n.State)
	}

	enabled = true
	if _, err := g.run(map[string]any{"sessionID": "S1", "eventType": "user_text_input"}); err != nil {
		t.Fatalf("run: %v", err)
	}
	if n, ok := sh.Find("S1"); !ok || n.State != "stopped" {
		t.Fatalf("监控打开时链未执行: state = %q, want %q", n.State, "stopped")
	}
}

// TestNodeGatewayReportsLinkIssues 存量旧画布的悬空（dangling）链接：引擎重建
// 时把链接完整性告警经 onError 通道上报（与废弃节点同一上报路径），画布本身
// 照跑（链接不再解析，取值一律按字面量）。
func TestNodeGatewayReportsLinkIssues(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetSheet(sh)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetSheet(nil)
	defer base.SetRuntime(nil)

	st, err := topologystore.LoadFrom(filepath.Join(t.TempDir(), "topology.json"))
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	// 编组内参数链接到没有任何祖先容器承载的暴露 id（悬空）。
	st.SetFlow([]byte(`{
		"layoutV": 82,
		"nodes": [
			{"id":"box","type":"group","data":{"title":"组","children":["inner"]}},
			{"id":"inner","type":"function","data":{
				"node":{"id":"inner","name":"Constant","params":[{"name":"value","type":"string","hasDefault":true,"defaultText":"D"}]},
				"values":{"value":{"$expose":"gone"}},"parent":"box"}}
		],
		"edges": []
	}`))

	var msgs []string
	g := newNodeEngineGateway(st, func(m string) { msgs = append(msgs, m) })
	if _, err := g.engine(); err != nil {
		t.Fatalf("engine: %v", err)
	}
	found := false
	for _, m := range msgs {
		if strings.Contains(m, "画布链接告警") && strings.Contains(m, "dangling") {
			found = true
		}
	}
	if !found {
		t.Fatalf("悬空链接应经 onError 上报: %v", msgs)
	}
}
