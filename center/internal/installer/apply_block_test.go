package installer

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	tStartMarker = "<!-- [openboss]:start"
	tEndMarker   = "<!-- [openboss]:end"
)

func TestApplyAgentMdBlock_prependsToTopWhenAbsent(t *testing.T) {
	current := "# 用户自己的内容\n\n## 项目说明\n"
	block := tStartMarker + " agent=opencode v=0.1.1 -->\n\n[openboss] 说明\n\n" + tEndMarker + " -->\n"
	out := applyAgentMdBlock(current, block, tStartMarker, tEndMarker)
	if !strings.HasPrefix(out, tStartMarker) {
		t.Fatalf("block not at top: %q", out)
	}
	if !strings.Contains(out, "# 用户自己的内容") {
		t.Fatalf("user content lost: %q", out)
	}
	if strings.Count(out, tStartMarker) != 1 || strings.Count(out, tEndMarker) != 1 {
		t.Fatalf("marker count != 1: %q", out)
	}
}

func TestApplyAgentMdBlock_replacesExistingBlock(t *testing.T) {
	current := tStartMarker + " agent=opencode v=0.1.0 -->\n\n旧内容\n\n" + tEndMarker + " -->\n\n# 用户自己的内容\n"
	block := tStartMarker + " agent=opencode v=0.1.1 -->\n\n新内容\n\n" + tEndMarker + " -->\n"
	out := applyAgentMdBlock(current, block, tStartMarker, tEndMarker)
	if strings.Contains(out, "旧内容") {
		t.Fatalf("old block not replaced: %q", out)
	}
	if !strings.Contains(out, "新内容") {
		t.Fatalf("new block missing: %q", out)
	}
	if !strings.Contains(out, "# 用户自己的内容") {
		t.Fatalf("user content lost: %q", out)
	}
	if got := strings.Count(out, "<!-- [openboss]:end -->"); got != 1 {
		t.Fatalf("end marker duplicated (count=%d): %q", got, out)
	}
	// 用户内容前的空行分隔保留
	if !strings.Contains(out, tEndMarker+" -->\n\n# 用户自己的内容") {
		t.Fatalf("user content merged into block: %q", out)
	}
}

func TestApplyAgentMdBlock_preservesUserByteRange(t *testing.T) {
	user := "# 用户自己的内容\n\n## 项目说明\n"
	block := tStartMarker + " -->\n\n[openboss] 说明\n\n" + tEndMarker + " -->\n"
	first := applyAgentMdBlock(user, block, tStartMarker, tEndMarker)
	second := applyAgentMdBlock(first, block, tStartMarker, tEndMarker)
	if first != second {
		t.Fatalf("not idempotent:\n%s\n---\n%s", first, second)
	}
	if !strings.HasSuffix(strings.TrimRight(second, "\n"), strings.TrimRight(user, "\n")) {
		t.Fatalf("user tail not preserved: %q", second)
	}
}

func TestStripAgentMdBlock_removesBlock(t *testing.T) {
	current := tStartMarker + " agent=opencode -->\n\n[openboss] 内容\n\n" + tEndMarker + " -->\n\n# 用户自己的内容\n"
	out := stripAgentMdBlock(current, tStartMarker, tEndMarker)
	if strings.Contains(out, "[openboss]") {
		t.Fatalf("block not stripped: %q", out)
	}
	if strings.TrimSpace(out) != "# 用户自己的内容" {
		t.Fatalf("user content altered: %q", out)
	}
}

func TestStripAgentMdBlock_noopWhenAbsent(t *testing.T) {
	current := "# 用户自己的内容\n"
	out := stripAgentMdBlock(current, tStartMarker, tEndMarker)
	if out != current {
		t.Fatalf("noop violated: %q", out)
	}
}

func TestBlockReplaceFile_createsMissingFile(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "AGENTS.md")
	block := tStartMarker + " -->\n\n[openboss]\n\n" + tEndMarker + " -->\n"
	if err := blockReplaceFile(target, writeTempBlock(t, dir, block), tStartMarker, tEndMarker); err != nil {
		t.Fatalf("blockReplaceFile: %v", err)
	}
	data, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !strings.Contains(string(data), "[openboss]") {
		t.Fatalf("block missing: %q", string(data))
	}
}

func TestWriteAgentMdBlock_createsMissingFile(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "AGENTS.md")
	body := "[openboss] OpenBoss is supervising this session\n\nbody"
	if err := writeAgentMdBlock(target, body, tStartMarker, tEndMarker); err != nil {
		t.Fatalf("writeAgentMdBlock: %v", err)
	}
	data, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !strings.Contains(string(data), tStartMarker+" -->") {
		t.Fatalf("start marker missing: %q", string(data))
	}
	if !strings.Contains(string(data), body) {
		t.Fatalf("body missing: %q", string(data))
	}
	if !strings.Contains(string(data), tEndMarker+" -->") {
		t.Fatalf("end marker missing: %q", string(data))
	}
}

func TestWriteAgentMdBlock_replacesExistingBlock(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "AGENTS.md")
	// Pre-existing block with old content; new body should replace it while
	// user content below stays untouched.
	oldBlock := tStartMarker + " -->\n\nOLD\n\n" + tEndMarker + " -->\n"
	user := "\n# user content\n"
	if err := os.WriteFile(target, []byte(oldBlock+user), 0o644); err != nil {
		t.Fatal(err)
	}
	newBody := "[openboss] NEW"
	if err := writeAgentMdBlock(target, newBody, tStartMarker, tEndMarker); err != nil {
		t.Fatalf("writeAgentMdBlock: %v", err)
	}
	data, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "OLD") {
		t.Fatalf("old block not replaced: %q", string(data))
	}
	if !strings.Contains(string(data), newBody) {
		t.Fatalf("new body missing: %q", string(data))
	}
	if !strings.Contains(string(data), "# user content") {
		t.Fatalf("user content lost: %q", string(data))
	}
}

func TestWriteAgentMdBlock_rejectsOversizedBody(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "AGENTS.md")
	oversized := strings.Repeat("x", maxAgentMdBlockBytes+1)
	if err := writeAgentMdBlock(target, oversized, tStartMarker, tEndMarker); err == nil {
		t.Fatal("expected size-cap error")
	}
}

func TestBlockRemoveFile_missingFileOK(t *testing.T) {
	dir := t.TempDir()
	if err := blockRemoveFile(filepath.Join(dir, "nope.md"), tStartMarker, tEndMarker); err != nil {
		t.Fatalf("blockRemoveFile on missing file: %v", err)
	}
}

func writeTempBlock(t *testing.T, dir, content string) string {
	t.Helper()
	// 直接写目标文件并返回块文件路径（不通过 srcAbs，测试算法本身）
	p := filepath.Join(dir, "block.md")
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	// 构造 src：块文件内容即完整块
	return p
}
