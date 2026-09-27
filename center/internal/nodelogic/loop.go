package nodelogic

import (
	"encoding/json"
	"strconv"
	"strings"
)

// 循环：回环闸门（跳出条件灵活可配 + 次数保险丝）。放在循环体出口：数据包
// 不满足跳出条件且循环次数未超上限 → 「继续」出口（连回循环起点，循环次数
// +1 透传）；满足跳出条件或超过上限 → 「跳出」出口。
//
// 跳出条件是一条完整条件（与条件判断同语法：{"field":"…","op":"…","value":"…"}，
// 操作符支持 >= <= > < = != 包含 等，值分号多候选），两种典型用法：
//   - 按次数：{"field":"loopCount","op":">=","value":"3"}（内部计数每过一圈 +1，
//     够数即跳出）
//   - 按状态：{"field":"State","op":"=","value":"working"}（查到状态变正常即跳出）
//
// 留空 = 不主动跳出，只靠次数保险丝。
// - @in 数据：上游整包 JSON（含 loopCount；无则从 0 起）
//   - @config 最大循环=10：保险丝：循环次数达到该值即强制跳出（防条件永不满足导致死循环）
//   - @config 跳出条件={"field":"loopCount","op":">=","value":"3"}：满足即跳出；留空 = 只靠保险丝
//
// - @out 继续：循环次数+1 后透传（连回循环起点，如 延迟执行）
// - @out 跳出：透传（循环结束）
//
// 输出 JSON：继续 / 跳出（出口键；命中侧为整包，另一侧为 nil）
func 循环(数据 map[string]any, 最大循环 string, 跳出条件 string) map[string]any {
	max := 10
	if n, err := strconv.Atoi(strings.TrimSpace(最大循环)); err == nil && n > 0 {
		max = n
	}
	count := toLoopCount(数据["loopCount"])
	breakout := false
	if c := parseLoopCond(跳出条件); c != nil {
		if hit, ok := condMatched(数据, *c); ok && hit {
			breakout = true
		}
	}
	if !breakout && count >= max {
		breakout = true
	}
	out := map[string]any{}
	if breakout {
		out["跳出"] = 数据
		out["继续"] = nil
		return out
	}
	pkt := map[string]any{}
	for k, v := range 数据 {
		pkt[k] = v
	}
	pkt["loopCount"] = count + 1
	out["继续"] = pkt
	out["跳出"] = nil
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
