// Windows 桌面单文件入口（boss app，以及 Windows 上无参数双击）：
// 后端已在跑 → 只开窗口；否则本进程启动后端，就绪后开窗；
// 窗口关闭后进程继续常驻后端（与旧的双 exe 方案行为一致）。
package app

import (
	"fmt"
	"net/http"
	"runtime"
	"time"

	"github.com/woohahahaaa/wogo/center/internal/appshell"
	"github.com/woohahahaaa/wogo/center/internal/port"
)

// runApp runs the desktop shell: window first, backend resident.
func runApp(dev bool, logf func(string, ...interface{})) error {
	portStr := readHandshakePort()
	startedByUs := false
	if portStr == "" || !backendReady(portStr) {
		errCh := make(chan error, 1)
		go func() { errCh <- runServer(dev, logf) }()
		deadline := time.Now().Add(30 * time.Second)
		for {
			select {
			case err := <-errCh:
				if runtime.GOOS == "windows" {
					appshell.MessageBox("OpenBoss", "后端启动失败: "+err.Error())
					return err
				}
				return fmt.Errorf("backend exited: %w", err)
			default:
			}
			if p := readHandshakePort(); p != "" {
				portStr = p
			}
			if portStr != "" && backendReady(portStr) {
				break
			}
			if time.Now().After(deadline) {
				if runtime.GOOS == "windows" {
					appshell.MessageBox("OpenBoss", "后端启动超时，请重新双击 OpenBoss 再试")
					return fmt.Errorf("backend startup timeout")
				}
				return fmt.Errorf("backend startup timeout")
			}
			time.Sleep(500 * time.Millisecond)
		}
		startedByUs = true
	}
	if !appshell.ShowWindow(portStr) {
		return fmt.Errorf("appshell: window unavailable")
	}
	if startedByUs {
		// 窗口关闭后阻塞，让本进程继续扮演常驻后端。
		select {}
	}
	return nil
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

func backendReady(portStr string) bool {
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%s/api/state", portStr))
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode < 500
}
