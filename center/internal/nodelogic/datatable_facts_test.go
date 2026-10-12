package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// 会话事实字段（标题/模型/项目/直接父）现在由画布写节点维护：newValues 支持
// {字段} 取上游数据包的值；空值不写；失败计数支持 +1。
func TestSessionSheetValueRefsAndFactWrites(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetSheet(sh)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	defer base.SetSheet(nil)
	sh.EnsureNodeForHost("opencode", "h1", "C", nil)
	sh.EnsureNodeForHost("opencode", "h1", "P", nil)

	SessionSheet(map[string]any{
		"sessionID": "C",
		"item":      map[string]any{"title": "任务A", "model": "m1", "project": "/p"},
		// parentSessionID 是被读取节点用旧值覆盖的同名字段；写回层级必须用
		// 事件单独保留的 reportedParentSessionID。
		"parentSessionID":         "OLD",
		"reportedParentSessionID": "P",
	}, "sessionID", "write",
		"SessionName;Model;Project;ParentSessionID",
		"{item.title};{item.model};{item.project};{reportedParentSessionID}",
		false, "", "")

	n, _ := sh.Find("C")
	if n.SessionName != "任务A" || n.Model != "m1" || n.Project != "/p" {
		t.Fatalf("facts not written: %q %q %q", n.SessionName, n.Model, n.Project)
	}
	if n.Parent == nil || n.Parent.SessionID != "P" {
		t.Fatalf("hierarchy not attached: %+v", n.Parent)
	}

	// 缺失引用 = 空值 → 跳过写入，不擦已有值。
	SessionSheet(map[string]any{"sessionID": "C", "item": map[string]any{}},
		"sessionID", "write", "SessionName", "{item.title}", false, "", "")
	if n.SessionName != "任务A" {
		t.Fatalf("empty ref must not wipe: %q", n.SessionName)
	}

	// 提醒失败计数：+1 语义，且读快照能取到（条件分流要用）。
	SessionSheet(map[string]any{"sessionID": "C"}, "sessionID", "write", "RemindFailedCount", "+1", false, "", "")
	SessionSheet(map[string]any{"sessionID": "C"}, "sessionID", "write", "RemindFailedCount", "+1", false, "", "")
	if n.RemindFailedCount != 2 {
		t.Fatalf("RemindFailedCount = %d, want 2", n.RemindFailedCount)
	}
	if got := base.SnapshotNode(n)["RemindFailedCount"]; got != 2 {
		t.Fatalf("snapshot RemindFailedCount = %v, want 2", got)
	}
}

// EyeID 是会话归属 eye 列（Center 的会话→eye 路由键）：画布写节点把它当普通
// 字符串列处理——写入值 JSON 可写、显式 null 可清、快照可回读。
func TestSessionSheetEyeIDColumnWritable(t *testing.T) {
	sh := sheet.New(5, nil)
	base.SetSheet(sh)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	defer base.SetSheet(nil)
	sh.EnsureNodeForHost("opencode", "h1", "C", nil)

	// When — 写入值 JSON 写 EyeID。
	SessionSheet(map[string]any{"sessionID": "C"}, "sessionID", "write", "", "", false, "", `{"EyeID":"h1_100_500"}`)

	// Then — 记录与快照都取到该列。
	n, _ := sh.Find("C")
	if n.EyeID != "h1_100_500" {
		t.Fatalf("EyeID = %q, want %q", n.EyeID, "h1_100_500")
	}
	if got := base.SnapshotNode(n)["EyeID"]; got != "h1_100_500" {
		t.Fatalf("snapshot EyeID = %v, want %q", got, "h1_100_500")
	}

	// When — 显式 null 清空该列。
	SessionSheet(map[string]any{"sessionID": "C"}, "sessionID", "write", "", "", false, "", `{"EyeID":null}`)

	// Then
	if n.EyeID != "" {
		t.Fatalf("EyeID after null = %q, want cleared", n.EyeID)
	}
}
