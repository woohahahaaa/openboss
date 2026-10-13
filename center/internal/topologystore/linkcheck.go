package topologystore

import (
	"fmt"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// 画布链接完整性校验（暴露参数 = 编组参数提升）。
//
// 规则与引擎构建时（base.NewEngine）以及前端 node/link-check.ts 完全同一套：
//   - 悬空 id：内部节点的 {"$expose":…} 找不到任何祖先容器的暴露项；
//   - 类型不匹配：暴露项的面板控件类型收不住被提升参数的取值域；
//   - 循环提升：把容器的参数暴露给它自己内部的容器（含自指）。
//
// 硬错误（循环提升）让引擎拒绝构建，ValidateFlow 也一样拒绝并给出原因；
// 悬空 / 类型不匹配是告警级：悬空链接执行期回落到参数声明默认值（画布照跑），
// 类型问题只影响面板控件形态——由 LinkIssues 列出来给画布提示，不阻断保存。

// LinkIssues 返回画布链接完整性问题的可读清单（空 = 合法）。解析失败返回 error。
func LinkIssues(flowJSON []byte) ([]string, error) {
	issues, err := base.ValidateExposeLinks(flowJSON)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(issues))
	for _, is := range issues {
		out = append(out, is.Text)
	}
	return out, nil
}

// ValidateFlow 拒绝非法画布（与前端 link-check 同一套规则的硬错误部分）：
// 有循环提升即报错并给出原因，调用方（画布保存/加载校验路径）据此拒绝。
func ValidateFlow(flowJSON []byte) error {
	issues, err := base.ValidateExposeLinks(flowJSON)
	if err != nil {
		return err
	}
	hard := make([]string, 0, len(issues))
	for _, is := range issues {
		if is.Hard() {
			hard = append(hard, is.Text)
		}
	}
	if len(hard) > 0 {
		return fmt.Errorf("画布链接完整性校验未通过：%s", strings.Join(hard, "；"))
	}
	return nil
}
