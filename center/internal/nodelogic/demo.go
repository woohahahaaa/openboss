// Package nodelogic 是这个节点系统的专用目录：Center、Session Activity
// Sheet、Bridge 三者交互的核心逻辑，后续会以 function 的形式搬到这里，
// 被「逻辑拓扑」自动扫描成节点。扫描器只扫这一个文件夹，不含其它源码。
//
// 节点注释约定（扫描器识别 @in / @config）：
//
//	@in     <参数名>：描述       该参数是「输入」——运行期从上游节点
//	                              的 JSON 输出里读取；端口标题显示参数名
//	@config <参数名>=<默认值>：描述  该参数是「用户设置」——扫描器按类型
//	                              自动渲染控件（bool→开关，string→输入框）
//
// 函数输出统一是单个 JSON（可含多个键），下游节点按 key 读取 value。
package nodelogic

// DemoNode 演示节点：验证「function → 节点」的自动识别，本身不做任何事。
//
// 输出：单个 JSON，含 sessionID / label / verbose / node 四个键。
//
// - @in sessionID：输入端口——从上游 JSON 输出的 sessionID 字段取本输入
// - @config verbose=false：用户设置（开关）——是否打印细节
// - @config label="默认标签"：用户设置（文字框）——结果的名字
func DemoNode(sessionID string, verbose bool, label string) map[string]any {
	if label == "" {
		label = "默认标签"
	}
	return map[string]any{
		"node":      "nodelogic.DemoNode",
		"sessionID": sessionID,
		"label":     label,
		"verbose":   verbose,
	}
}
