package nodelogic

import (
	"encoding/json"
	"strconv"
	"strings"
)

// loopGate 是循环容器的门槛（回环闸门：跳出条件灵活可配 + 次数保险丝）——
// 节点引擎实现细节，不是面板上的节点类型：画布上放的是循环容器（Loop 卡片），
// 引擎在容器入口按容器自身的 maxLoops / breakCondition 调用这里判定「继续 /
// 跳出」（见 base.runLoopContainer 与 runner.go 的 "Loop" 分派）。
//
// 判定：数据包不满足跳出条件且循环次数未超上限 → 「继续」出口（连回循环起点，
// 循环次数 +1 透传）；满足跳出条件或超过上限 → 「跳出」出口。
//
// 跳出条件是一条完整条件（与 Condition 同语法：{"field":"…","op":"…","value":"…"}，
// 操作符支持 >= <= > < = != 包含 等，值分号多候选），两种典型用法：
//   - 按次数：{"field":"loopCount","op":">=","value":"3"}（内部计数每过一圈 +1，
//     够数即跳出）
//   - 按状态：{"field":"State","op":"=","value":"working"}（查到状态变正常即跳出）
//
// 留空 = 不主动跳出，只靠次数保险丝。
// 容器配置（values，由引擎按容器卡片取值）：
//   - maxLoops=10：保险丝：循环次数达到该值即强制跳出（防条件永不满足导致死循环）
//   - breakCondition={"field":"loopCount","op":">=","value":"3"}：满足即跳出；留空 = 只靠保险丝
//
// 输出 JSON：continue / break（出口键；命中侧为整包，另一侧为 nil）
func loopGate(data map[string]any, maxLoops string, breakCondition string) map[string]any {
	max := 10
	if n, err := strconv.Atoi(strings.TrimSpace(maxLoops)); err == nil && n > 0 {
		max = n
	}
	count := toLoopCount(data["loopCount"])
	breakout := false
	if c := parseLoopCond(breakCondition); c != nil {
		if hit, ok := condMatched(data, *c); ok && hit {
			breakout = true
		}
	}
	if !breakout && count >= max {
		breakout = true
	}
	out := map[string]any{}
	if breakout {
		out["break"] = data
		out["continue"] = nil
		return out
	}
	pkt := map[string]any{}
	for k, v := range data {
		pkt[k] = v
	}
	pkt["loopCount"] = count + 1
	out["continue"] = pkt
	out["break"] = nil
	return out
}

// parseLoopCond 解析单条跳出条件（condItem JSON）；空/非法返回 nil。
func parseLoopCond(raw string) *condItem {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	var c condItem
	if err := json.Unmarshal([]byte(raw), &c); err != nil {
		return nil
	}
	return &c
}

// toLoopCount 从包字段取循环次数（int/float/字符串均容）。
func toLoopCount(v any) int {
	switch x := v.(type) {
	case int:
		return x
	case int64:
		return int(x)
	case float64:
		return int(x)
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil {
			return n
		}
		return 0
	default:
		return 0
	}
}
