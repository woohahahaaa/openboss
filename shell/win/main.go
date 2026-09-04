// OpenBoss Windows 壳：确保后端在跑，然后开原生 WebView2 窗口加载 PWA。
// 后端常驻（跟随 ~/.openboss/port 握手文件），窗口关闭只退出壳本身。
// 编译：GOOS=windows GOARCH=amd64 go build -ldflags "-H windowsgui"
package main

import (
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
	"unsafe"

	"github.com/jchv/go-webview2"
)

const defaultPort = "18799"

func readPort() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	data, err := os.ReadFile(filepath.Join(home, ".openboss", "port"))
	if err != nil {
		return ""
	}
	s := string(data)
	for len(s) > 0 && (s[len(s)-1] == '\n' || s[len(s)-1] == '\r' || s[len(s)-1] == ' ') {
		s = s[:len(s)-1]
	}
	return s
}

func backendReady(port string) bool {
	req, err := http.NewRequest(http.MethodGet, "http://127.0.0.1:"+port+"/api/state", nil)
	if err != nil {
		return false
	}
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode < 500
}

func startBackend(dir string) bool {
	cmd := exec.Command(filepath.Join(dir, "OpenBossBackend.exe"), "serve")
	cmd.Stdout = nil
	cmd.Stderr = nil
	cmd.Dir = dir
	if err := cmd.Start(); err != nil {
		messageBox("OpenBoss", "启动后端失败: "+err.Error())
		return false
	}
	return true
}

func messageBox(title, text string) {
	user32 := syscall.NewLazyDLL("user32.dll")
	mb := user32.NewProc("MessageBoxW")
	tp, _ := syscall.UTF16PtrFromString(title)
	mp, _ := syscall.UTF16PtrFromString(text)
	mb.Call(0, uintptr(unsafe.Pointer(mp)), uintptr(unsafe.Pointer(tp)), 0x10)
}

func main() {
	dir, err := os.Executable()
	if err != nil {
		messageBox("OpenBoss", "定位程序目录失败: "+err.Error())
		return
	}
	dir = filepath.Dir(dir)

	port := readPort()
	if port == "" {
		port = defaultPort
	}
	if !backendReady(port) {
		if !startBackend(dir) {
			return
		}
		for i := 0; i < 60; i++ {
			time.Sleep(500 * time.Millisecond)
			if p := readPort(); p != "" {
				port = p
			}
			if backendReady(port) {
				break
			}
		}
		if !backendReady(port) {
			messageBox("OpenBoss", "后端启动超时，请重新双击 OpenBoss.exe 再试")
			return
		}
	}

	w := webview2.NewWithOptions(webview2.WebViewOptions{
		AutoFocus: true,
		WindowOptions: webview2.WindowOptions{
			Title:  "OpenBoss",
			Width:  1200,
			Height: 800,
			Center: true,
			IconId: 1,
		},
	})
	if w == nil {
		messageBox("OpenBoss", "缺少 WebView2 运行时，请安装后重试:\nhttps://developer.microsoft.com/microsoft-edge/webview2/")
		return
	}
	defer w.Destroy()
	w.Navigate("http://127.0.0.1:" + port + "/")
	w.Run()
}
