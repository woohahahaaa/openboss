//go:build !windows

// 非 Windows 占位：桌面 WebView 窗口仅 Windows 提供（macOS 走 Swift 壳）。
package appshell

// ShowWindow 始终返回 false。
func ShowWindow(port string) bool {
	return false
}

// MessageBox 无实现。
func MessageBox(title, text string) {}
