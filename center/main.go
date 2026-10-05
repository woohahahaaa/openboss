package main

import (
	"fmt"
	"os"

	"github.com/woohahahaaa/wogo/center/internal/app"
)

func main() {
	err := app.Run(os.Args[1:])
	if err == nil {
		return
	}
	// `boss service status` 用退出码表达自启状态（3=未装，4=暂停），正文
	// 已经打在 stdout，这里静默按码退出，避免重复报错。
	if code, ok := app.ExitCode(err); ok {
		os.Exit(code)
	}
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}
