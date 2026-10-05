package app

// `boss upgrade` 与 /api/update* 的后端实现。版本对比、下载校验、原地替换
// 都在 internal/selfupdate；这里负责把它接进命令分发、HTTP 接口，以及
// "升级完成后重启到新版本"的收尾动作。

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/selfupdate"
)

// upgradeTimeout 是一次升级从检查到替换完成的上限。
const upgradeTimeout = 10 * time.Minute

// startUpdateChecker 启动版本检查：延迟几秒首次检查，之后周期刷新；结果
// 供 /api/update 和设置页使用。检查失败只留在状态里，不影响 Center 运行。
func startUpdateChecker(ctx context.Context) *selfupdate.Checker {
	checker := selfupdate.NewChecker(Version)
	go checker.Run(ctx)
	return checker
}

// startUpgrade 在后台执行一次升级：下载校验替换，成功后退出本进程让守护
// 拉起新二进制。beforeRestart 在退出前调用（持久化 sheet 等）。
func startUpgrade(updater *selfupdate.Checker, beforeRestart func(), logf func(string, ...interface{})) {
	go func() {
		exe, err := os.Executable()
		if err != nil {
			updater.EndUpgrade(fmt.Errorf("upgrade: locate executable: %w", err))
			return
		}
		// 用户敲的可能是 ~/.local/bin 下的符号链接：替换链接本身是错的。
		exe = resolveExePath(exe)
		eyeDir := filepath.Join(filepath.Dir(exe), "EYE")
		ctx, cancel := context.WithTimeout(context.Background(), upgradeTimeout)
		defer cancel()
		_, updated, err := selfupdate.Upgrade(ctx, Version, exe, eyeDir)
		if err != nil {
			updater.EndUpgrade(err)
			logf("update: %v", err)
			return
		}
		if !updated {
			updater.EndUpgrade(nil)
			return
		}
		if beforeRestart != nil {
			beforeRestart()
		}
		logf("update: files replaced; restarting into the new version")
		restartAfterUpgrade(exe)
	}()
}

// runUpgrade 实现 `boss upgrade`：检查、下载校验、原地替换，然后用刚换好
// 的新二进制执行 `up`——它会发现运行中的后端版本不一致并完成重启。
func runUpgrade() error {
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("upgrade: locate executable: %w", err)
	}
	exe = resolveExePath(exe)
	eyeDir := filepath.Join(filepath.Dir(exe), "EYE")

	fmt.Printf("boss upgrade: current version %s\n", Version)
	ctx, cancel := context.WithTimeout(context.Background(), upgradeTimeout)
	defer cancel()
	latest, updated, err := selfupdate.Upgrade(ctx, Version, exe, eyeDir)
	if err != nil {
		return err
	}
	if !updated {
		fmt.Printf("boss upgrade: already up to date (latest %s)\n", latest)
		return nil
	}
	fmt.Printf("boss upgrade: updated to %s; restarting backend...\n", latest)
	// 必须重新执行新文件：本进程内存里还是旧版本，直接调 runUp 会拿旧
	// Version 去比较，永远看不到"版本错位"。
	cmd := exec.Command(exe, "up")
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Env = os.Environ()
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("upgrade: restart with new binary: %w", err)
	}
	return nil
}

// restartAfterUpgrade 让刚换好的二进制被重新拉起，然后退出本进程：服务
// 管理器（launchd/systemd/任务计划）和本地守护循环都会把退出的 serve 重拉
// 成新文件；只有前台手跑的 serve 没人管，先补一个守护再退。
func restartAfterUpgrade(exePath string) {
	noop := func(string, ...interface{}) {}
	if !serviceActive() && !supervisorAlive(noop) {
		cmd := exec.Command(exePath, "up")
		cmd.Env = os.Environ()
		applyDetach(cmd)
		if err := cmd.Start(); err == nil {
			_ = cmd.Process.Release()
		}
	}
	// 给 /api/update/apply 的响应留出送达时间，然后退出交给守护重拉。
	time.Sleep(300 * time.Millisecond)
	os.Exit(0)
}
