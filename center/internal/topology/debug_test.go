package topology

import (
	"os"
	"testing"
)

func TestDebugScanTS(t *testing.T) {
	dir := t.TempDir()
	content := "export function fmtSession(name: string, quietSec = 300): string {\n    return name\n}\n"
	if err := os.WriteFile(dir+"/b.ts", []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := Scan(dir, "")
	t.Logf("dir=%s nodes=%d fileCount=%d err=%v", res.Dir, res.NodeCount, res.FileCount, err)
	for _, n := range res.Nodes {
		t.Logf("node %s %s", n.FilePath, n.Name)
	}
}
