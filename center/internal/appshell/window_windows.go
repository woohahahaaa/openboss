//go:build windows

// Windows 桌面壳窗口：WebView2 原生窗口加载 PWA。
package appshell

import (
	"syscall"
	"unsafe"

	"github.com/jchv/go-webview2"
)

// ShowWindow 打开 1200x800 的 WebView2 窗口并阻塞到窗口关闭。
// WebView2 运行时缺失时弹系统提示框并返回 false。
func ShowWindow(port string) bool {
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
		MessageBox("OpenBoss", "缺少 WebView2 运行时，请安装后重试:\nhttps://developer.microsoft.com/microsoft-edge/webview2/")
		return false
	}
	setDarkTitleBar(w.Window())
	defer w.Destroy()
	w.Navigate("http://127.0.0.1:" + port + "/")
	w.Run()
	return true
}

// setDarkTitleBar 把标题栏切成深色主题（Win10 20H1+/11 用 attribute 20，
// 1809–1909 回退 19；再老的系统不支持则静默保持亮色）。
func setDarkTitleBar(hwnd unsafe.Pointer) {
	if hwnd == nil {
		return
	}
	dwm := syscall.NewLazyDLL("dwmapi.dll")
	proc := dwm.NewProc("DwmSetWindowAttribute")
	on := uint32(1)
	if r1, _, _ := proc.Call(uintptr(hwnd), 20, uintptr(unsafe.Pointer(&on)), 4); r1 != 0 {
		proc.Call(uintptr(hwnd), 19, uintptr(unsafe.Pointer(&on)), 4)
	}
}

// MessageBox 弹一个系统错误提示框（windowsgui 下没有 stderr 可用）。
func MessageBox(title, text string) {
	user32 := syscall.NewLazyDLL("user32.dll")
	mb := user32.NewProc("MessageBoxW")
	tp, _ := syscall.UTF16PtrFromString(title)
	mp, _ := syscall.UTF16PtrFromString(text)
	mb.Call(0, uintptr(unsafe.Pointer(mp)), uintptr(unsafe.Pointer(tp)), 0x10)
}
