package config

import (
	"os"
	"path/filepath"
	"testing"
)

// TestEnsureAutoPromptOnDiskDoesNotSeed 断言启动只保证目录存在，不往磁盘上
// 种默认文案：没有文件时 DefaultsFrom 直接读内置，升级即可跟随新默认。
func TestEnsureAutoPromptOnDiskDoesNotSeed(t *testing.T) {
	dir := t.TempDir()
	got, err := EnsureAutoPromptOnDisk(dir)
	if err != nil {
		t.Fatalf("EnsureAutoPromptOnDisk: %v", err)
	}
	if got != filepath.Join(dir, "auto-prompt") {
		t.Fatalf("dir = %q, want the auto-prompt folder", got)
	}
	entries, err := os.ReadDir(got)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("auto-prompt dir must stay empty (no seeding), got %v", entries)
	}
}

// TestEnsureAutoPromptOnDiskDropsRedundantCopies 断言与内置默认相同的副本
// （以及空文件）被清掉——它们不是用户改动，删掉后自然跟随 release 默认；
// 与内置不同的文件（用户改动）保持原样并继续生效。
func TestEnsureAutoPromptOnDiskDropsRedundantCopies(t *testing.T) {
	dir := t.TempDir()
	pdir := filepath.Join(dir, "auto-prompt")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "reminder.md"), []byte(EmbeddedReminderText()), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "progress.md"), []byte("custom progress"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "agentmd.md"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := EnsureAutoPromptOnDisk(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(pdir, "reminder.md")); !os.IsNotExist(err) {
		t.Fatalf("identical reminder.md must be removed, stat err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(pdir, "agentmd.md")); !os.IsNotExist(err) {
		t.Fatalf("empty agentmd.md must be removed, stat err = %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(pdir, "progress.md"))
	if err != nil || string(raw) != "custom progress" {
		t.Fatalf("user-edited progress.md must be kept, got %q err %v", raw, err)
	}
	cfg, err := DefaultsFrom(dir)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ReminderText != EmbeddedReminderText() {
		t.Fatal("removed file must fall back to the embedded reminder")
	}
	if cfg.ProgressReportText != "custom progress" {
		t.Fatalf("ProgressReportText = %q, want the user override", cfg.ProgressReportText)
	}
}

// TestRemoveAutoPrompt 断言「恢复默认」依赖的删除语义：删掉 override 后
// 回到内置文案，文件不存在不算错，未知字段报错。
func TestRemoveAutoPrompt(t *testing.T) {
	dir := t.TempDir()
	pdir := filepath.Join(dir, "auto-prompt")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "reminder.md"), []byte("stale"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := RemoveAutoPrompt(dir, "ReminderText"); err != nil {
		t.Fatalf("RemoveAutoPrompt: %v", err)
	}
	cfg, err := DefaultsFrom(dir)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ReminderText != EmbeddedReminderText() {
		t.Fatalf("ReminderText = %q, want the embedded default after removal", cfg.ReminderText)
	}
	if err := RemoveAutoPrompt(dir, "ReminderText"); err != nil {
		t.Fatalf("removing a missing override must not error: %v", err)
	}
	if err := RemoveAutoPrompt(dir, "Nope"); err == nil {
		t.Fatal("unknown field must error")
	}
}
