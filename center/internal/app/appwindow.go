// Windows 桌面单文件入口（boss app，以及 Windows 上无参数双击）：
// 后端拉起收口到 `boss up` 子进程——已健康就直通，否则由 up 负责拉起并
// 等到就绪（必要时 re-exec 出 detached 守护）。就绪后开窗；窗口关闭即
// 壳退出，后端由守护常驻，不受壳退出影响。
package app

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"

	"github.com/woohahahaaa/wogo/center/internal/appshell"
	"github.com/woohahahaaa/wogo/center/internal/port"
)

// runApp runs the desktop shell: delegate backend startup to `boss up`, then
// open the window and block until the user closes it. The backend runs under
// up's detached supervisor, so closing the window never kills it.
func runApp(dev bool, logf func(string, ...interface{})) error {
	// 无条件跑一次 `boss up`，不做「已健康就直通」的快路径：up 是幂等的，
	// 后端健康且版本一致时毫秒级退出 0；而版本检查（后端与当前二进制版本
	// 不一致就重启）只在 up 里做，跳过它会让升级后的用户一直连到旧后端。
	upErr := runUpChild(dev)
	if upErr != nil {
		logf("app: %v", upErr)
	}
	portStr := readHandshakePort()
	// up 报错不立刻判定失败：边缘失败（如重启竞态）后后端可能已经就绪；
	// 只有 up 报错且健康探测也失败时才告诉用户。
	if upErr != nil && !backendReady(portStr) {
		failure := fmt.Errorf("后端启动失败: %w (日志: %s)", upErr, upLogPathOrPlaceholder())
		if runtime.GOOS == "windows" {
			appshell.MessageBox("OpenBoss", failure.Error())
		}
		return failure
	}
	if portStr == "" {
		err := fmt.Errorf("appshell: backend port handshake missing after `boss up`")
		if runtime.GOOS == "windows" {
			appshell.MessageBox("OpenBoss", err.Error())
		}
		return err
	}
	if !appshell.ShowWindow(portStr) {
		return fmt.Errorf("appshell: window unavailable")
	}
	return nil
}

// runUpChild executes `boss up [--dev]` as a child process and waits for it
// to exit. up owns every platform detach detail and only exits 0 once the
// backend is healthy. serve never runs inside this shell process, so a
// version-mismatch restart (which terminates center.lock's PID) can no longer
// kill the shell itself.
func runUpChild(dev bool) error {
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("app: locate executable: %w", err)
	}
	args := []string{"up"}
	if dev {
		args = append(args, "--dev")
	}
	cmd := exec.Command(exe, args...)
	cmd.Env = os.Environ()
	// stdout/stderr 留空即接空设备：windowsgui 壳没有可继承的控制台，up 的
	// 输出本来也只进 ~/.openboss/log/center.log。
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("app: boss up: %w", err)
	}
	return nil
}

// upLogPathOrPlaceholder 取后端日志路径用于错误提示；定位失败时退回字面
// 路径（它仍然是对用户最有用的信息）。
func upLogPathOrPlaceholder() string {
	if path, err := upLogPath(); err == nil {
		return path
	}
	return "~/.openboss/log/center.log"
}

func readHandshakePort() string {
	path, err := port.DefaultPath()
	if err != nil {
		return ""
	}
	p, err := port.Read(path)
	if err != nil {
		return ""
	}
	return fmt.Sprint(p)
}

// backendReady reports whether the backend at portStr answers /api/state with
// a status below 500. The probe itself lives in up.go (probeBackend) so the
// desktop shell and `boss up` can never drift on what "healthy" means.
func backendReady(portStr string) bool {
	_, ok := probeBackend(portStr)
	return ok
}
