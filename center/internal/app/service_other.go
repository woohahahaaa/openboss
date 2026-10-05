//go:build !darwin && !linux && !windows

package app

import "errors"

// 其他平台（*BSD 等）暂无服务管理实现：`boss up` 仍可用 detached 守护，
// 只是不会自动注册开机自启。
var errServiceUnsupported = errors.New("service: autostart is not supported on this platform")

func serviceInstalled() bool { return false }

func serviceActive() bool { return false }

func serviceInstall() error { return errServiceUnsupported }

func serviceUninstall() error { return errServiceUnsupported }

func serviceStart(quiet bool) error { return errServiceUnsupported }

func serviceStop(quiet bool) error { return errServiceUnsupported }

func serviceStatus() error { return errServiceUnsupported }
