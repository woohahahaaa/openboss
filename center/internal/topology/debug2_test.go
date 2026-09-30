package topology

import (
	"testing"
)

func TestDebugGoTsMix(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "a.go", `// LookupSession 查询某 host 下 session 是否存在。
// 支持多行注释。
func LookupSession(hostID string, project string, maxRetry int) (found bool, err error) {
	return false, nil
}

func helper(x int) {}
`)
	write(t, dir, "b.ts", "export function fmtSession(name: string, quietSec = 300, mode: 'light' | 'dark' = 'light'): string {\n    return name\n}\n\nexport const pick = (list: string[], limit: number = 10) => list.slice(0, limit)\n")
	res, err := Scan(dir, "")
	t.Logf("err=%v nodes=%d files=%d", err, res.NodeCount, res.FileCount)
	for _, n := range res.Nodes {
		t.Logf("  %s :: %s [%s]", n.FilePath, n.Name, n.Language)
	}
}
