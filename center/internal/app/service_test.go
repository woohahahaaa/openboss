package app

import (
	"errors"
	"fmt"
	"testing"
)

// TestExitCodeTranslatesServiceStatus 断言 `boss service status` 的退出码契约：
// 安装脚本靠码判断自启装没装，普通错误必须落回默认的退出 1。
func TestExitCodeTranslatesServiceStatus(t *testing.T) {
	cases := []struct {
		name string
		err  error
		code int
		ok   bool
	}{
		{"nil", nil, 0, false},
		{"not installed", serviceStatusExit{serviceExitNotInstalled}, serviceExitNotInstalled, true},
		{"paused", serviceStatusExit{serviceExitInstalledPaused}, serviceExitInstalledPaused, true},
		{"wrapped", fmt.Errorf("wrap: %w", serviceStatusExit{serviceExitNotInstalled}), serviceExitNotInstalled, true},
		{"ordinary error", errors.New("boom"), 0, false},
	}
	for _, tc := range cases {
		code, ok := ExitCode(tc.err)
		if ok != tc.ok || code != tc.code {
			t.Fatalf("%s: got (%d, %v), want (%d, %v)", tc.name, code, ok, tc.code, tc.ok)
		}
	}
}
