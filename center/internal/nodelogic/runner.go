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
// 输出可以是整包 map（大多数节点），也可以是数组（读取「命中所有」/ 查询
// EYE / Foreach：数组直接作为数据流内容）。
func runNode(ctx base.NodeContext) (any, error) {
	values := ctx.Values
	switch ctx.Name {
	case "EyeEvent", "Eye Event", "Timer":
		// 旧画布的历史触发头（名字 alias）：面板已不再提供这两个可放置节点
		// （节点类型随触发器容器上线删除，旧存档由功能标记重建），引擎只为
		// 旧存档把它们的输入包原样向下流动。新画布用触发器容器
		// （Trigger: Timer / Trigger: Eye Event）。
		return ctx.Packet, nil
	case "Eye Event Info":
		// 事件触发运行的上下文包：引擎把事件数据包投给 Scope 内的这个节点。
		return ctx.Packet, nil
	case "Constant":
		return Constant(values["valueType"], values["value"]), nil
	case "JsonMerge", "Json Merge":
		// 外接值并进数据包的一个字段（常量卡 → in:value；配置 field）。
		return JsonMerge(packetMap(ctx), values["field"], auxStr(ctx.Aux, ctx.ID, "value")), nil
	case "Condition":
		return Condition(packetMap(ctx), injectCondValues(values["rules"], condExternal(ctx.Aux, ctx.ID))), nil
	case "Session Sheet":
		// 读取的「命中所有」输出模式：按筛选字段行（值取自数据包）筛出全部命中
		// 记录，输出就是数组本身。旧画布的 filterField/filterValues 继续兼容。
		if values["op"] == "read" && values["outputMode"] == "all" {
			return sessionSheetQueryAll(packetMap(ctx), values["matchFields"], auxStr(ctx.Aux, ctx.ID, "filterValues"), values["filterField"], values["filterValues"]), nil
		}
		return SessionSheet(packetMap(ctx), values["matchFields"], values["op"], values["writeFields"], values["newValues"],
			values["createIfMissing"] == "true", auxStr(ctx.Aux, ctx.ID, "createValues"), auxStr(ctx.Aux, ctx.ID, "writeValues")), nil
	case "Extract":
		return Extract(packetMap(ctx), values["field"], values["defaultValue"]), nil
	case "Foreach":
		return foreachLegacy(ctx.Packet, values["arrayField"]), nil
	case "BossQuiet", "Boss Quiet":
		return bossTool("boss_quiet", packetMap(ctx)), nil
	case "BossProgress", "Boss Progress":
		return bossTool("boss_progress", packetMap(ctx)), nil
	case "BossTool", "BossStop":
		// 旧画布兼容：迁移前的 BossTool（全类型）与 BossStop（只停止）节点按
		// 上游 eventType 自行认领；新画布已拆成 BossQuiet / BossProgress +
		// 「Session Sheet 写 stopped」（stopped 写入值 常量）。Center 不再
		// 提供「发送中止」节点。
		return bossTool(jsonField(packetMap(ctx), "eventType"), packetMap(ctx)), nil
	case "Subsession Check", "subsessioncheck", "ChildCheck", "Child Check", "SubsessionCheck":
		// 单一口径（旧 SubsessionCheck 已并入 Child Check，面板名现为
		// Subsession Check）：直接 child 在活动表里按 parentSessionID 发现，
		// 表里没有时退回包内 childSessionIDs。
		// 状态清单两种给法：外接输入口（常量节点，优先级高）或本节点的
		// 「状态清单」配置（可提升到父级面板，整组共用一份）。都没有 = 零命中。
		// 后四个名字是旧画布的历史别名，行为与 Subsession Check 完全一致。
		states := auxStr(ctx.Aux, ctx.ID, "states")
		if states == "" {
			states = values["states"]
		}
		return ChildCheck(packetMap(ctx), states, values["field"]), nil
	case "ClearProgress", "Clear Progress":
		return ClearProgress(packetMap(ctx)), nil
	case "QueryEye", "Query Eye":
		return QueryEye(ctx.Packet, values["arrayField"], values["sessionFields"]), nil
	case "Delay":
		return Delay(packetMap(ctx), values["delaySeconds"]), nil
	case "Loop":
		// 循环容器的门槛：画布上没有可摆放的 Loop 节点类型（面板不列它），
		// 这个名字只由引擎在容器入口调用（base.runLoopContainer）。
		return loopGate(packetMap(ctx), values["maxLoops"], values["breakCondition"]), nil
	case "SendReminder", "Send Reminder":
		return SendReminder(packetMap(ctx), values["remindSource"], values["remindText"]), nil
	default:
		return nil, fmt.Errorf("画布中的节点 %s 尚无引擎实现", ctx.Name)
	}
}

// packetMap 取上游数据包为 map 形态。数据包是数组（数组直传节点的输出）时
// 返回空 map——map 类节点按"没有字段"处理（条件走 other、写表跳过），数组
// 只能被 Foreach 容器 / 查询 EYE / Foreach 节点这类数组消费者消费。
// 收到数组时向 debug console 上报一条类型不匹配（这种接错线原本是静默无效果，
// 现在画布自己把问题暴露出来）。
func packetMap(ctx base.NodeContext) map[string]any {
	switch ctx.Packet.(type) {
	case []any, []string:
		base.ReportToDebugConsole("", "", "node_type_mismatch",
			fmt.Sprintf("节点 %s 收到的是数组，但它按整包字段读取——已按空包处理；数组请连给 Foreach 容器/节点或查询 EYE", ctx.Name))
		return nil
	default:
		m, _ := ctx.Packet.(map[string]any)
		return m
	}
}

// auxStr 读取节点外接输入口（in:<名>）收到的常量值（Constant 节点输出的 value 键）；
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
// value:<规则号>:<条件号>（0 起，与卡片上的输入口一一对应）。
func condExternal(aux map[string]map[string]any, nodeID string) map[string]string {
	if aux == nil || len(aux[nodeID]) == 0 {
		return nil
	}
	out := map[string]string{}
	for name, pkt := range aux[nodeID] {
		if !strings.HasPrefix(name, "value:") {
			continue
		}
		m, ok := pkt.(map[string]any)
		if !ok {
			continue
		}
		// 外部值来源：常量节点与提取字段节点输出的键都是「值」（value）。
		v := toStr(m["value"])
		out[name] = strings.TrimSpace(v)
	}
	return out
}

// injectCondValues 把外接输入口收到的值写回对应条件的 Value（值留空且操作符
// 需要比较值的条件），让 条件判断 只面对一份完整配置。
func injectCondValues(rulesJson string, external map[string]string) string {
	if len(external) == 0 {
		return rulesJson
	}
	var rules []condRule
	if err := json.Unmarshal([]byte(rulesJson), &rules); err != nil {
		return rulesJson
	}
	changed := false
	for i := range rules {
		for j := range rules[i].Conds {
			c := &rules[i].Conds[j]
			if c.Op == "empty" || c.Op == "notEmpty" || strings.TrimSpace(c.Value) != "" {
				continue
			}
			if v, ok := external[fmt.Sprintf("value:%d:%d", i, j)]; ok && v != "" {
				c.Value = v
				changed = true
			}
		}
	}
	if !changed {
		return rulesJson
	}
	b, err := json.Marshal(rules)
	if err != nil {
		return rulesJson
	}
	return string(b)
}
