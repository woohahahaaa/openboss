package nodelogic

import (
	"strconv"
	"strings"
)

// 条件分流 是通用 switch-case 节点：读取「值」，与每一路分路的「对比值」比较，
// 命中哪路哪路输出 true（可作为多路分支，也可只做是/否二路）。
// - @in 值：待判断的字段值（如 事件类型 / 状态 / 任意字段）
//   - @config 操作符=等于：比较方式
//     @options 操作符=等于|不等于|包含|大于|小于|为空
//   - @config 分路=：要分出去的路；用「路名:对比值」逐项写，竖线分隔；
//     例：running:running|stopped:stopped|其他:；留空 = 默认是/否两路
//   - @config 对比值=：单路模式的比较基准（与分路二选一）
//
// 输出 JSON：每路一个布尔键；无操作符/对比值的单路比较时给出 是/否
func 条件分流(值 string, 操作符 string, 分路 string, 对比值 string) map[string]any {
	if 操作符 == "" {
		操作符 = "等于"
	}
	result := func(a, b string) bool {
		switch 操作符 {
		case "等于":
			return a == b
		case "不等于":
			return a != b
		case "包含":
			return strings.Contains(a, b)
		case "大于":
			x, errX := strconv.ParseFloat(a, 64)
			y, errY := strconv.ParseFloat(b, 64)
			return errX == nil && errY == nil && x > y
		case "小于":
			x, errX := strconv.ParseFloat(a, 64)
			y, errY := strconv.ParseFloat(b, 64)
			return errX == nil && errY == nil && x < y
		case "为空":
			return strings.TrimSpace(a) == ""
		default:
			return a == b
		}
	}

	out := map[string]any{"通过值": 值}
	routes := parseRoutes(分路)
	if len(routes) == 0 {
		out["是"] = result(值, 对比值)
		out["否"] = !result(值, 对比值)
		return out
	}
	hit := ""
	for _, r := range routes {
		matched := result(值, r.compare)
		out[r.name] = matched
		if matched && hit == "" {
			hit = r.name
		}
	}
	out["命中"] = hit
	return out
}

type route struct {
	name    string
	compare string
}

// parseRoutes 解析「路名:对比值|路名:对比值」。省略对比值时与路名同值。
func parseRoutes(raw string) []route {
	var out []route
	for _, part := range strings.Split(raw, "|") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if idx := strings.Index(part, ":"); idx >= 0 {
			name := strings.TrimSpace(part[:idx])
			cmp := strings.TrimSpace(part[idx+1:])
			if name != "" {
				out = append(out, route{name: name, compare: cmp})
			}
		} else {
			out = append(out, route{name: part, compare: part})
		}
	}
	return out
}
