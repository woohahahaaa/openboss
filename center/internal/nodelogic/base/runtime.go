package base

import (
	"sync"

	"github.com/woohahahaaa/wogo/center/internal/sheet"
)

// Runtime 把节点执行与 Center 真实能力接起来：会话活动表（SetSheet 绑定
// 同实例）、动作日志、发送提醒、boss 工具处理。app 启动时装配一次；
// 缺省为 nil 时节点退回 stub 行为（画布测试不怕空转）。
type Runtime struct {
	Sheet *sheet.Sheet
	// Log 记录一次节点执行的业务日志（action/detail 与硬编码路径等价）；
	// nil = 不记录（测试）。
	Log func(sessionID, action, detail string)
	// SendReminder 送一条提醒到会话的配对 eye；返回是否成功。
	SendReminder func(sessionID, text string) bool
	// SendAbort 向会话的配对 eye 发一次中止请求（send.abort），让 Agent 当前
	// 一轮停止执行；返回是否送达。capability 回复（eye 声明不支持）不算传输
	// 失败——OnError 已单独上报。
	SendAbort func(sessionID string) bool
	// RemindText 按提醒来源渲染提醒正文：source = supervisor / progress
	// 提示语（与设置页的两份全局文案同名）；sessionID 用于取该会话的
	// 静默/进度上下文做变量替换。返回渲染后的正文。
	RemindText func(source, sessionID string) string
	// Boss 处理一次 boss 工具调用：eventType= boss_quiet|boss_stop|boss_progress
	// （与外部 eventType 分派一致），detail 携带调用参数（minutes/
	// progressPercent/remainingSeconds），返回 (成功, 详情)。
	Boss          func(eventType, sessionID string, detail map[string]any) (bool, string)
	RemoveSession func(sessionID string)
	// QuerySession 向 EYE 查询一条会话的存在状态：host/agent/sessionID 是活动
	// 表的身份三键，host 用于把查询钉到对应主机的 eye（多主机同 agent 同
	// sessionID 时消歧）。返回轮询结果（ok|archived|not_found|error）、详情，
	// 以及查询顺带拿到的会话事实（title/model/project，键与画布读取字段
	// 一致）；事实由画布写回活动表，空值表示不刷新该字段。
	// nil = 未装配（节点退回 stub：ok）。
	QuerySession func(host, agent, sessionID string) (轮询结果, 详情 string, 事实 map[string]string)
}

var (
	rtMu   sync.RWMutex
	rtInst *Runtime
)

// SetRuntime binds the process-wide runtime. Called once by app at startup.
func SetRuntime(r *Runtime) {
	rtMu.Lock()
	defer rtMu.Unlock()
	rtInst = r
	if r != nil {
		SetSheet(r.Sheet)
	}
}

// ActiveRuntime 返回已装配的运行时；未装配时为 nil。
func ActiveRuntime() *Runtime {
	rtMu.RLock()
	defer rtMu.RUnlock()
	return rtInst
}

// Reporter 是节点向 debug console（统一 debug 日志）上报自身动作的出口。
// app 启动时注入 *debuglog.Log（满足 AppendDecision 签名）；nil = 不上报
// （测试 / 面板预览）。reportToDebugConsole 是节点侧唯一入口：agent/sessionID/
// kind/text 语义与 debuglog.AppendDecision 完全一致，kind 走其封闭集
// （节点动作用 node_* 前缀类型）。
type Reporter interface {
	AppendDecision(agent, sessionID, kind, text string)
}

var reporter struct {
	mu sync.RWMutex
	r  Reporter
}

// SetReporter binds the process-wide reporter. Called once by app at startup.
func SetReporter(r Reporter) {
	reporter.mu.Lock()
	defer reporter.mu.Unlock()
	reporter.r = r
}

// errReporter 是引擎错误的出口：执行链里无处向上冒泡的错误（如 Delay 异步
// 续跑失败）经它上报。app 启动时注入（接系统通知 + 日志）；nil = 不上报。
var errReporter struct {
	mu sync.RWMutex
	r  func(string)
}

// SetErrorReporter binds the process-wide engine-error reporter.
func SetErrorReporter(r func(string)) {
	errReporter.mu.Lock()
	defer errReporter.mu.Unlock()
	errReporter.r = r
}

// ReportEngineError 上报一条引擎执行错误。未装配时是 no-op（测试/面板预览）。
func ReportEngineError(text string) {
	errReporter.mu.RLock()
	r := errReporter.r
	errReporter.mu.RUnlock()
	if r == nil {
		return
	}
	r(text)
}

// ReportToDebugConsole 让节点直接向 debug console 上报一条决策。未装配 reporter
// 时是 no-op——画布在无 Center runtime 的上下文（面板预览/测试）仍可执行。
func ReportToDebugConsole(agent, sessionID, kind, text string) {
	reporter.mu.RLock()
	r := reporter.r
	reporter.mu.RUnlock()
	if r == nil {
		return
	}
	r.AppendDecision(agent, sessionID, kind, text)
}
