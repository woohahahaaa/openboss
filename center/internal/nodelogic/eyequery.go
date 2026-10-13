package nodelogic

import (
	"strings"
	"sync"

	"github.com/woohahahaaa/wogo/center/internal/nodelogic/base"
	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// QueryEye：向 EYE 查询待查会话的存在状态，作为入口2 轮询结果状态机的数据源。
// 输入是一个「会话对象数组」（读取「命中所有」直接输出数组，整包就是数组；
// 也可从整包 map 的 arrayField 字段取）。数组里每个对象用身份三键描述一条
// 会话，有哪些就查哪些；显式空数组 = 零查询（筛选没命中就是查零个）；只有
// 数组字段缺失时才兜底枚举活动表全部会话（画布单独拖本节点时的便利默认）。
// 查询逐条并发发出（单条超时由 runtime 钩子控制），结果按原顺序汇总。
// 输出就是查询结果数组本身：每元素 = {sessionID, agent, host, result, detail}。
//
// 输出数组：每元素 = {sessionID, agent, host, result, detail, title, model, project}
//
//	result ∈ ok | archived | not_found | error
//	title/model/project 是查询顺带拿到的会话事实（供画布写回活动表）；
//	字段缺失 = 空值，画布上的写节点按「空值不写」跳过。
//
//	@ui {
//	  "name": "Query Eye",
//	  "description": "QueryEye：向 EYE 查询待查会话的存在状态，作为入口2 轮询结果状态机的数据源。输入是一个「会话对象数组」（读取「命中所有」直接输出数组，整包就是数组；也可从整包 map 的 arrayField 字段取）。数组里每个对象用身份三键描述一条会话，有哪些就查哪些；显式空数组 = 零查询（筛选没命中就是查零个）；只有数组字段缺失时才兜底枚举活动表全部会话（画布单独拖本节点时的便利默认）。查询逐条并发发出（单条超时由 runtime 钩子控制），结果按原顺序汇总。",
//	  "params": [
//	    {"name":"data","type":"any","hasDefault":false,"defaultText":"","role":"in","help":"上游整包 JSON 或数组（数组直传；map 时读 arrayField 字段）"},
//	    {"name":"arrayField","type":"string","hasDefault":true,"defaultText":"sessions","role":"config","help":"包内「待查会话对象数组」字段名（支持点路径）；单个对象/单个 ID 字符串 = 只查那一条，显式空数组 = 零查询，字段缺失 = 查活动表里所有会话"},
//	    {"name":"sessionFields","type":"string","hasDefault":true,"defaultText":"sessionID;agent;host","role":"config","help":"数组对象内三个身份键的字段名，分号分隔（默认预置，可自定义）"}
//	  ],
//	  "outs": [
//	    {"name":"items","help":"逐条结果（数组逐项投递：每元素一包，循环体内判断单条结果用）"},
//	    {"name":"all","help":"整个结果数组（数组直传下游，如 Foreach 容器）"}
//	  ],
//	  "layout": [
//	    [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//	    [{"key":"arrayField","component":"text","label":"数组字段","placeholder":"包内「待查会话对象数组」字段名，支持点路径","default":"sessions"}],
//	    [{"key":"sessionFields","component":"text","label":"会话字段","placeholder":"数组对象内三个身份键的字段名，分号分隔","default":"sessionID;agent;host"}],
//	    [{"key":"items","component":"output","label":"逐条结果","type":"JSON"}],
//	    [{"key":"all","component":"output","label":"整个结果数组","type":"数组"}]
//	  ]
//	}
func QueryEye(data any, arrayField string, sessionFields string) []any {
	if arrayField == "" {
		arrayField = "sessions"
	}
	fields := splitList(sessionFields)
	// 默认预置三键：会话 ID / agent / host；用户可自定义名字，缺失槽位补默认名。
	defaults := []string{"sessionID", "agent", "host"}
	for len(fields) < 3 {
		fields = append(fields, defaults[len(fields)])
	}
	targets := queryTargets(data, arrayField, fields)
	results := make([]any, len(targets))
	var wg sync.WaitGroup
	for i := range targets {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i] = queryOne(targets[i])
		}(i)
	}
	wg.Wait()
	return results
}

// queryTarget is one session to query, resolved to the sheet's identity triple.
type queryTarget struct {
	sessionID string
	agent     string
	host      string
}

// toArrayItems 把任意值装箱成 []any（[]any 直用、[]string 装箱；其他视为
// 空——查询清单只会是这两种形态）。
func toArrayItems(v any) []any {
	switch x := v.(type) {
	case []any:
		return x
	case []string:
		out := make([]any, 0, len(x))
		for _, s := range x {
			out = append(out, s)
		}
		return out
	default:
		return nil
	}
}

// queryTargets resolves the query list: an array packet (读取「命中所有」直接
// 输出数组) is the list itself; a map packet reads its arrayField (default
// sessions). An explicit EMPTY array means exactly that — query nothing
// (筛选 found no suspects); only a MISSING key falls back to every session in
// the activity sheet, so a node dragged onto a bare canvas still has a
// sensible default. Elements carrying only a session ID get agent/host
// backfilled from the sheet so the host-aware query can still pin the right eye.
func queryTargets(data any, arrayField string, fields []string) []queryTarget {
	// 数组输入：整包就是待查清单（读取「命中所有」/ 查询 EYE 输出的数组）。
	if arr, ok := data.([]any); ok {
		out := resolveTargets(arr, fields)
		backfillTargets(out)
		return out
	}
	if arr, ok := data.([]string); ok {
		out := resolveTargets(boxArray(arr), fields)
		backfillTargets(out)
		return out
	}
	m, _ := data.(map[string]any)
	var out []queryTarget
	if v, ok := jsonPath(m, arrayField); ok {
		// 显式清单：给多少查多少，空清单 = 零查询（不退化成全表）；
		// 给单个对象（如 {sessionID,...}）= 只查那一条；给单个 ID 字符串
		// （如循环支线包里的 sessionID 键）= 也只查那一条。
		switch x := v.(type) {
		case map[string]any:
			out = append(out, queryTarget{
				sessionID: strings.TrimSpace(jsonField(x, fields[0])),
				agent:     strings.TrimSpace(jsonField(x, fields[1])),
				host:      strings.TrimSpace(jsonField(x, fields[2])),
			})
		case string:
			out = append(out, queryTarget{sessionID: strings.TrimSpace(x)})
		default:
			out = resolveTargets(toArrayItems(v), fields)
		}
		backfillTargets(out)
		return out
	}
	if r := base.ActiveRuntime(); r != nil && r.Sheet != nil {
		for _, n := range r.Sheet.All() {
			if n == nil || n.SessionID == "" {
				continue
			}
			out = append(out, queryTarget{sessionID: n.SessionID, agent: n.Agent, host: n.HostID})
		}
	}
	return out
}

// resolveTargets 把数组元素解析成查询目标：map 元素按三键字段名取值，纯字符串
// 元素按会话 ID 处理。
func resolveTargets(items []any, fields []string) []queryTarget {
	var out []queryTarget
	for _, it := range items {
		switch y := it.(type) {
		case map[string]any:
			out = append(out, queryTarget{
				sessionID: strings.TrimSpace(jsonField(y, fields[0])),
				agent:     strings.TrimSpace(jsonField(y, fields[1])),
				host:      strings.TrimSpace(jsonField(y, fields[2])),
			})
		case string:
			out = append(out, queryTarget{sessionID: strings.TrimSpace(y)})
		}
	}
	return out
}

// backfillTargets 为只带 sessionID 的目标从活动表补齐 agent/host，保证
// host-aware 查询能锁定正确的 eye。
func backfillTargets(out []queryTarget) {
	for i := range out {
		if out[i].sessionID != "" && (out[i].agent == "" || out[i].host == "") {
			if n, ok := sheetNode(out[i].sessionID); ok {
				if out[i].agent == "" {
					out[i].agent = n.Agent
				}
				if out[i].host == "" {
					out[i].host = n.HostID
				}
			}
		}
	}
}

// boxArray 把 []string 装箱成 []any（nil 安全）。
func boxArray(arr []string) []any {
	out := make([]any, 0, len(arr))
	for _, s := range arr {
		out = append(out, s)
	}
	return out
}

// sheetNode looks up one sheet node (nil, false when absent or unbound).
func sheetNode(sessionID string) (*sheet.Node, bool) {
	r := base.ActiveRuntime()
	if r == nil || r.Sheet == nil {
		return nil, false
	}
	n, found := r.Sheet.Find(sessionID)
	if !found || n == nil {
		return nil, false
	}
	return n, true
}

// 查询一条 queries one session through the runtime hook and shapes the result
// packet. A missing hook (node-panel/test context) degrades to ok.
func queryOne(t queryTarget) map[string]any {
	result, detail := "ok", ""
	var facts map[string]string
	if r := base.ActiveRuntime(); r != nil && r.QuerySession != nil {
		result, detail, facts = r.QuerySession(t.host, t.agent, t.sessionID)
	}
	out := map[string]any{
		"sessionID": t.sessionID,
		"agent":     t.agent,
		"host":      t.host,
		"result":    result,
		"detail":    detail,
	}
	for k, v := range facts {
		if strings.TrimSpace(v) != "" {
			out[k] = v
		}
	}
	return out
}
