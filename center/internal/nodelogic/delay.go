package nodelogic

import (
	"strconv"
	"strings"
)

// 延迟执行：把收到的数据包延迟 N 秒再放行给下游（只延迟不重发：下游照常
// 执行一次）。与「定时器」的区别：定时器是无征兆的周期触发；本节点是被
// 数据驱动后的「睡 N 秒再继续」，用于支线里的间隔控制（如 not_found 复查）。
// 等待在引擎内异步进行，不阻塞同链其他分支。
// - @in 数据：上游整包 JSON（原样透传）
//   - @config 延迟秒=3：等待秒数（可填小数如 0.5；留空/非法 = 3）
//
// 输出 JSON：上游原字段 + delaySeconds（引擎标记：读到它就把本包的下游投递挂起
// 指定秒数；标记由引擎摘除，不会到达下游节点）
func 延迟执行(数据 map[string]any, 延迟秒 string) map[string]any {
	out := map[string]any{}
	for k, v := range 数据 {
		out[k] = v
	}
	out["delaySeconds"] = parseDelaySeconds(延迟秒, 3)
	return out
}

// parseDelaySeconds 解析延迟秒配置：float 秒；空/负/非法回落 def。
func parseDelaySeconds(raw string, def float64) float64 {
	s := strings.TrimSpace(raw)
	if s == "" {
		return def
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || f < 0 {
		return def
	}
	return f
}
