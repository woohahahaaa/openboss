package nodelogic

import (
	"fmt"
	"strings"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
)

// NodeRunner 是画布引擎的节点分派表：按节点名执行对应节点函数。节点函数是
// 中文名（Go 里不可跨包调用），分派只能留在本包；这里用包级变量而不是函数
// 暴露——节点扫描器只把顶层「函数」扫成面板节点，变量不会进面板。
var NodeRunner base.NodeRunner = runNode

// runNode 按节点名分发执行；values 来自画布配置，aux 是辅助输入口收到的包。
func runNode(ctx base.NodeContext) (map[string]any, error) {
	values := ctx.Values
	switch ctx.Name {
	case "EYE活动", "定时器":
		// 触发节点：把事件/周期数据包原样作为数据继续向下流动。
		return ctx.Packet, nil
	case "常量":
		return 常量(values["值"]), nil
	case "条件判断":
		return 条件判断(ctx.Packet, values["规则"], auxValue(ctx.Aux, ctx.ID, "比较值")), nil
	case "Session Activity Sheet":
		return SessionActivitySheet(ctx.Packet, values["匹配字段"], values["写入字段"], values["新值"], auxValue(ctx.Aux, ctx.ID, "常量值")), nil
	case "提取字段":
		return 提取字段(ctx.Packet, values["字段"], values["默认值"]), nil
	case "调用boss工具":
		return 调用boss工具(ctx.Packet), nil
	case "发送提醒":
		return 发送提醒(ctx.Packet, values["提醒文案"]), nil
	case "从会话活动表中删除记录":
		return 从会话活动表中删除记录(ctx.Packet, values["匹配字段"]), nil
	default:
		return nil, fmt.Errorf("画布中的节点 %s 尚无引擎实现", ctx.Name)
	}
}

// auxValue 取辅助输入口收到的包里「值」键，转字符串（常量输出 {值:X}）。
func auxValue(aux map[string]map[string]any, nodeID, port string) string {
	if aux == nil {
		return ""
	}
	pkt, ok := aux[nodeID][port].(map[string]any)
	if !ok {
		return ""
	}
	return strings.TrimSpace(toStr(pkt["值"]))
}
