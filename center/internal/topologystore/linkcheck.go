package topologystore

import (
	"fmt"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// 画布链接完整性校验（存量旧画布的编组参数提升链接）。
//
// 提升机制已整体移除（执行期不解析链接，取值一律按字面量），这里保留链接
// 形态的识别与校验，用来兜住手改或跨版本残留的旧画布。规则与引擎构建时
// （base.NewEngine）同一套：
//   - 悬空 id：内部节点的 {"$expose":…} 找不到任何祖先容器的暴露项；
//   - 类型不匹配：暴露项的面板控件类型收不住被提升参数的取值域；
//   - 循环提升：把容器的参数暴露给它自己内部的容器（含自指）。
//
// 硬错误（循环提升）让引擎拒绝构建，ValidateFlow 也一样拒绝并给出原因；
// 悬空 / 类型不匹配是告警级：链接不再解析（按空值处理），画布照跑，
// 由 LinkIssues 列出来给画布提示，不阻断保存。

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

// ValidateFlow 拒绝非法画布（base/expose.go 链接校验规则里的硬错误部分）：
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
