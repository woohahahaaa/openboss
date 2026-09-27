package nodelogic

import (
	"encoding/json"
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
		return 条件判断(ctx.Packet, injectCondValues(values["规则"], condExternal(ctx.Aux, ctx.ID))), nil
	case "Session Sheet":
		// 读取的「命中所有」输出模式：筛出全部命中记录，输出固定数组。
		if values["操作"] == "读取" && values["输出模式"] == "命中所有" {
			return sessionSheetQueryAll(auxStr(ctx.Aux, ctx.ID, "筛选值"), values["筛选字段"], values["筛选值"]), nil
		}
		return SessionSheet(ctx.Packet, values["匹配字段"], values["操作"], values["写入字段"], values["新值"]), nil
	case "提取字段":
		return 提取字段(ctx.Packet, values["字段"], values["默认值"]), nil
	case "逐个处理":
		return 逐个处理(ctx.Packet, values["数组字段"]), nil
	case "执行 boss 工具", "调用boss工具":
		return 调用boss工具(ctx.Packet), nil
	case "子会话状态判断":
		return 子会话状态判断(ctx.Packet, auxStr(ctx.Aux, ctx.ID, "状态"), values["字段"]), nil
	case "查询 EYE":
		return 查询EYE(ctx.Packet, values["数组字段"], values["会话字段"]), nil
	case "延迟执行":
		return 延迟执行(ctx.Packet, values["延迟秒"]), nil
	case "循环":
		return 循环(ctx.Packet, values["最大循环"], values["跳出条件"]), nil
	case "发送提醒":
		return 发送提醒(ctx.Packet, values["提醒来源"], values["提醒文案"]), nil
	default:
		return nil, fmt.Errorf("画布中的节点 %s 尚无引擎实现", ctx.Name)
	}
}

// auxStr 读取节点外接输入口（in:<名>）收到的常量值（常量节点输出的「值」键）；
// 未连接返回空串。
func auxStr(aux map[string]map[string]any, nodeID, port string) string {
	if aux == nil {
		return ""
	}
	pkt, ok := aux[nodeID][port]
	if !ok {
		return ""
	}
	m, ok := pkt.(map[string]any)
	if !ok {
		return ""
	}
	return strings.TrimSpace(toStr(m["value"]))
}

// condExternal 收集条件判断各外接输入口收到的值：口名形如
// 值:<规则号>:<条件号>（0 起，与卡片上的输入口一一对应）。
func condExternal(aux map[string]map[string]any, nodeID string) map[string]string {
	if aux == nil || len(aux[nodeID]) == 0 {
		return nil
	}
	out := map[string]string{}
	for name, pkt := range aux[nodeID] {
		if !strings.HasPrefix(name, "值:") {
			continue
		}
		m, ok := pkt.(map[string]any)
		if !ok {
			continue
		}
		// 外部值来源：常量节点输出「值」；提取字段节点输出「提取值」。
		v := toStr(m["value"])
		if strings.TrimSpace(v) == "" {
			v = toStr(m["value"])
		}
		out[name] = strings.TrimSpace(v)
	}
	return out
}

// injectCondValues 把外接输入口收到的值写回对应条件的 Value（值留空且操作符
// 需要比较值的条件），让 条件判断 只面对一份完整配置。
func injectCondValues(规则 string, 外接 map[string]string) string {
	if len(外接) == 0 {
		return 规则
	}
	var rules []condRule
	if err := json.Unmarshal([]byte(规则), &rules); err != nil {
		return 规则
	}
	changed := false
	for i := range rules {
		for j := range rules[i].Conds {
			c := &rules[i].Conds[j]
			if c.Op == "为空" || c.Op == "非空" || strings.TrimSpace(c.Value) != "" {
				continue
			}
			if v, ok := 外接[fmt.Sprintf("值:%d:%d", i, j)]; ok && v != "" {
				c.Value = v
				changed = true
			}
		}
	}
	if !changed {
		return 规则
	}
	b, err := json.Marshal(rules)
	if err != nil {
		return 规则
	}
	return string(b)
}
