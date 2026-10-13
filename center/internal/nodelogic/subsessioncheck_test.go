// subsessioncheck.go 的节点实现测试：旧「Subsession Check」节点类型已并入
// Child Check（子会话发现口径现在是 ChildCheck 的一部分，用例见 entry1_test.go
// 的「子会话状态判断」一组），这里只剩同文件的 Clear Progress 节点。
package nodelogic

import (
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestClearProgressNodeWipesFourFields asserts the Clear Progress node clears
// all four progress fields and passes the packet through.
func TestClearProgressNodeWipesFourFields(t *testing.T) {
	sh := sheet.New(5, nil)
	sh.EnsureNodeForHost("opencode", "h1", "P", nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	base.SetSheet(sh)
	defer base.SetRuntime(nil)

	pct, secs := 42, int64(3600)
	sh.UpdateProgress("P", &pct, &secs)
	sh.SetProgressRemindedAt("P", 1234)

	out := ClearProgress(map[string]any{"sessionID": "P", "eventType": "boss_stop"})
	if out["cleared"] != true {
		t.Fatalf("cleared = %v, want true", out["cleared"])
	}
	if out["eventType"] != "boss_stop" {
		t.Fatalf("packet not passed through: %+v", out)
	}
	n, _ := sh.Find("P")
	if n.ProgressReportedAt != 0 || n.ProgressPercent != nil || n.RemainingSeconds != nil || n.ProgressRemindedAt != 0 {
		t.Fatalf("progress not cleared: %+v", n)
	}
}
