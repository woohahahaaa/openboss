package nodelogic

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// TestZZRealFlowBossStop 用线上 topology.json 的真实画布跑一次 boss_stop，
// 观察 Sheet 是否落到 stopped。
func TestZZRealFlowBossStop(t *testing.T) {
	home, _ := os.UserHomeDir()
	raw, err := os.ReadFile(filepath.Join(home, ".openboss", "topology.json"))
	if err != nil {
		t.Skip(err)
	}
	var doc struct {
		Flow string `json:"flow"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	sh := sheet.New(5, nil)
	base.SetRuntime(&base.Runtime{Sheet: sh})
	defer base.SetRuntime(nil)
	base.SetSheet(sh)
	sh.EnsureNodeForHost("opencode-v2", "h1", "S1", nil)
	eng, err := base.NewEngine([]byte(doc.Flow), NodeRunner)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	t.Logf("deprecated nodes: %v", eng.Deprecated())
	runErr := eng.Run(map[string]any{"sessionID": "S1", "eventType": "boss_stop", "agent": "opencode-v2", "host": "h1"})
	t.Logf("Run error: %v", runErr)
	n, ok := sh.Find("S1")
	if !ok {
		t.Fatalf("S1 记录不见了")
	}
	t.Logf("after boss_stop: state=%q", n.State)
	if n.State != sheet.StateStopped {
		t.Fatalf("state=%q want stopped", n.State)
	}
}
