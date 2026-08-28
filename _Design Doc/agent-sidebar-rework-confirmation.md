# Agent 侧边栏 / 安装 / 卸载 / Agent MD 接管体系重构 — 需求确认单

> 用户指示：先总结，用户批改后开工。本文件是唯一批改基准，实现阶段对照本文逐条验收。
> 状态：**等待用户批改**（尚未确认，禁止开始实现）。

---

## A. 侧边栏交互

| # | 需求 | 我的理解 | 落点 |
|---|------|---------|------|
| A1 | 去掉 Agent 目录上常驻设置按钮 | 常驻设置 icon 删除；**hover 到 Agent 行时**右侧才出现设置 icon | `AgentSidebar.tsx` `.wg-agent-settings` 改 hover 显隐 |
| A2 | 设置 icon 点击进入详情弹窗 | 复用 `AgentSettingsModal`，直接进 detail 视图；不再从列表页开始 | 同上 |
| A3 | 详情弹窗显示本机/远程 + 远程 IP | detail 视图顶部加一行「本机 / 远程（IP: xxx）」 | `AgentSettingsModal` + central 需要提供 location/IP 信息 |
| A4 | 同一弹窗内右下角：重启 + 终止 **Agent 本身** | 见 F 章（manifest 控制声明驱动，可选功能；eye 侧不加 sub-function） |
| A5 | 左下角：重新安装 | 现有「重新安装」按钮移到左下角 | 同上 |
| A6 | 侧边栏头部「Agent」右侧加号 icon | 常驻；点击弹出安装弹窗 | `AgentSidebar.tsx` 新增 |

## B. Agent MD 接管状态（详情弹窗内单独一行）

| # | 需求 | 我的理解 |
|---|------|---------|
| B1 | 位置 | 详情弹窗**最上方单独一行**：`Agent MD 接管` 右侧显示状态 |
| B2 | 三态 | ① 完全和最新版本一致（指纹存在 + 内容 hash 与 central 当前配置一致）② 有指纹但版本不一致 ③ 连指纹都没有 |
| B3 | 按钮规则 | ① 仅「预览」；②③「预览」+「更新」 |
| B4 | 更新动作 | 调 `applyAgentMd` 重新注入最新指纹块（已有能力） |
| B5 | 本机限制 | 本机：正常三态；**远程：显示「未知」** + 括号备注"只有本机 Agent 可以被检查" + 「如何自己检查」按钮 → 新弹窗显示远程机上的实际目录路径（纯提示） |
| B6 | 预览 | 仅本机。全屏弹窗：左上标题、右上关闭；内容只读；**指纹段高亮**；打开时**自动滚动到指纹段第一行** |

## C. 侧边栏展示逻辑（记录驱动 + 激活驱动）

| # | 需求 | 我的理解 |
|---|------|---------|
| C1 | 不再扫描 EYE 目录自动展示 | 侧边栏只显示：**已添加记录** 的 Agent + **收到过活动信息**的 Agent |
| C2 | 后台记录表 | central 新增持久化「已添加 Agent」表（计划 `~/.openboss/` 状态文件） |
| C3 | 添加时机 | 安装成功（自动安装成功 / 手动点「安装成功」）→ 记录 → 侧边栏出现 |
| C4 | 激活 | 未记录但收到某 Agent 插件活动信息 → 自动出现在侧边栏 |
| C5 | 持续显示 | 一旦出现（记录或激活），无论在线与否都展示该分类条目 |
| C6 | 移除 | 详情弹窗内「从侧边栏移除」按钮 → 删除记录；提示"移除后，下次收到该 Agent 活动信息时该分类会重新出现"；移除后若再也没收到消息 → 不再展示 |

## D. 首次空状态（新用户）

| # | 需求 | 我的理解 |
|---|------|---------|
| D1 | 界面 | 纯色背景，无侧边栏 Agent 列表，**左下角系统设置按钮也不需要**；中心一个小弹窗 |
| D2 | 弹窗内容 | 扫描 EYE 目录读 manifest → 每行：Agent 名、插件版本等 + 右侧「安装到本机」「安装到远程」；**无标题** |
| D3 | 弹窗尺寸 | 中心小弹窗（约 500×600 量级，具体尺寸不固定，比加号弹窗小） |

## E. 安装弹窗（加号入口，非首次用户）

| # | 需求 | 我的理解 |
|---|------|---------|
| E1 | 内容 | 与首次弹窗完全一致（Agent 列表 + 两个安装按钮），仅呈现为弹窗、尺寸略大 |
| E2 | 安装到本机 | 先查本机文件状态 → 步骤列表（每行要求 + 右侧状态：未完成/已完成/已安装）→ 按钮随完成度：全部「已安装」→「重新安装」；部分 →「更新」；全未 →「安装」 → 执行自动安装（复用 `InstallGuideModal` 自动模式） |
| E3 | 安装到远程 | 手动安装样式：行动指引 + 步骤表（复用 `InstallGuideModal` 手动模式，每行下载/复制）+「下载安装文件」（zip 打包下载）→ 下载后弹窗询问「安装成功 / 没有成功」 |
| E4 | 记录 | 点「安装成功」→ 与自动安装同样记录（C3） |

## F. 重启 / 终止 Agent（可选能力，用户 2026-08-28 批改后重写）

**已确认**：重启/终止的对象是 **Agent 软件本身**（不是 PID 级进程控制）；
workbuddy/chatgpt 每 session 一进程，复杂 → 重启/终止是**可选项**；
插件不支持则不显示按钮；自主安装后若插件不支持自动重启 → 弹提示让用户手动重启。

**勘察发现（已有实现，意见据此给出）**：
- `central/internal/installer/installer.go` 已有 `RestartOpenCode`（SIGTERM→3s→SIGKILL→PATH 上则 spawn）/ `RestartOpenClaw`（SIGTERM→等 supervisor 拉起）/ `RestartDeclared`（按 manifest 声明分派）
- **manifest 已有 `restart.process` 声明字段**，`/api/plugin/install` 与 `cmd/install-eye` 安装成功后自动调用
- 结论：**不需要在 eye sub-function 里加重启/终止**——eye 插件跑在 Agent 进程内部，重启宿主=自杀，做不到；
  正确架构 = **能力声明在 manifest（eye 侧），执行在 central（进程控制）**，与本需求"可选项"天然吻合

| # | 建议方案（待用户确认） |
|---|---------|
| F1 | manifest 扩展控制声明：`restart.process`（已有）+ `terminate`（新增：FindPIDs+SIGTERM，不 spawn），或合并为 control 对象 |
| F2 | central 新增按 agent 名解析的 control API（现有 `processControl` 是按 PID；新增按进程名） |
| F3 | 支持矩阵初版：opencode ✅ / openclaw ✅（均已实现）；workbuddy ❓ / chatgpt ❌（暂不声明 → 按钮隐藏 → "留空"） |
| F4 | 安装完成后：manifest 声明了 restart → 自动重启（现状已有）；未声明 → 弹提示「请手动重启 {agent} 使插件生效」 |
| F5 | UI：按钮显隐由 plugin detail 返回的 manifest 控制声明驱动；**仅在线 Agent 显示**（离线/远程不显示） |

## G. 详情弹窗内 Agent 列表（用户表示没懂此问题，待再次澄清）

**用户原话描述**（原文）：「点击设置进去后……'一周内（7天内）活跃过'的这个分类下的 Agent，它会显示这个 Agent 是本机的还是远程的……每行显示一个 Agent，并显示它当前是否在线的状态……每个 Agent 右边有两个按钮重启和终止……」

**我的新旧理解对比，二选一待用户拍板**：
- 理解甲（当前默认）：详情弹窗只显示**当前点进去的这个 Agent**：本机/远程(+IP)、在线状态、版本、安装详情、MD 状态行、左下重装、右下重启/终止、移除按钮
- 理解乙：详情弹窗内显示**该 Agent 所属分类下所有 Agent 的行**（每行：Agent 名+本机/远程+在线状态+重启/终止按钮），再加当前 Agent 的详情

## H. 卸载 与 更新版本（manifest 扩展）

| # | 需求 | 我的理解 |
|---|------|---------|
| H1 | manifest 增加卸载操作 | 由安装 ops 反向推导卸载 ops，新增到 manifest 结构/生成逻辑 |
| H2 | 卸载读取服役目录 manifest | **读本地已安装版本**的 manifest（如用户还在 1.0.0，按 1.0.0 卸载，即使最新 1.0.1） |
| H3 | 安全 | 涉及修改文件：先备份 + 原子更新 |
| H4 | 详情内卸载按钮 | 本机且检测安装成功 → 详情里有「卸载」按钮 |
| H5 | 更新版本 | 详情显示当前版本；低于最新 → 「更新版本」按钮 = **按旧 manifest 卸载 → 按 central 最新 manifest 安装** |

## I. operator.Agent 目录结构（用户 2026-08-28 指示，执行侧架构）

**用户指示**：central 里建专门文件夹 `operator.Agent`，每个 Agent 一个子文件夹，存放工具
（安装、卸载、重启、查询等，具体工具由我归类）。

**我的归类设计（待确认）**：

```
central/internal/operatoragent/            ← 包名小写（Go 约定）；目录即用户指定名
├── operator.go                            ← Operator 接口 + 注册表 + Capability 枚举
├── registry.go                            ← name → Operator 查找、可用能力查询
├── opencode/opencode.go                   ← opencode 工具实现
├── openclaw/openclaw.go                   ← openclaw 工具实现
├── workbuddy/workbuddy.go                 ← workbuddy 工具实现（暂留空）
└── chatgpt/chatgpt.go                     ← chatgpt 工具实现（暂留空）
```

**Operator 接口（统一归类，v2 — 削掉 Query）**：

```go
type Operator interface {
    Agent() string                    // "opencode" / "openclaw" / ...
    Capabilities() []Capability       // 该 Agent 支持哪些工具（无则按钮不显示）
    Restart(ctx) error                // 重启 Agent 软件本身（内部自找 PID，无需独立进程发现）
    Terminate(ctx) error              // 终止 Agent 软件本身（不重新拉起，内部自找 PID）
    Install(ctx, manifest) error      // 薄封装：manifest → installer 通用执行
    Uninstall(ctx, manifest) error    // 薄封装：manifest 反向 → 备份+原子卸载
}
```

**为什么没有 Query / 进程发现（用户 2026-08-28 质疑后结论）**：
- 在线/离线、本机/远程、IP、进程拓扑 → **全部来自 eye 插件 WebSocket 汇报**（现有 state 机制），
  central 不需要自行发现进程
- `FindPIDs` 只是 Restart/Terminate 的**内部实现步骤**（重启前须知当前有无存活 PID 才能决定
  拉起还是先杀再拉），不暴露为独立工具/能力

**按 Agent 的工具矩阵（初版，v2）**：

| Agent | Restart | Terminate | Install | Uninstall |
|-------|:---:|:---:|:---:|:---:|
| opencode | ✅ 现成 RestartOpenCode 迁入 | ✅ FindPIDs+SIGTERM | 通用 | 通用 |
| openclaw | ✅ 现成 RestartOpenClaw 迁入 | ⚠️ gateway 终止后靠 supervisor，先留空 | 通用 | 通用 |
| workbuddy | ❌ 留空 | ❌ 留空 | 通用 | 通用 |
| chatgpt | ❌ 留空 | ❌ 留空 | 通用 | 通用 |

**归类原则说明**：
- **安装/卸载/更新**：ops 执行逻辑对所有 Agent 相同（manifest 驱动），保留在 `installer` 通用层，
  operator 只做薄封装提供统一入口（`agentInstall(name)` / `agentUninstall(name)`）
- **重启/终止/查询**：per-Agent 差异最大，是 operator 子目录的核心内容
- **能力矩阵 = UI 按钮显隐的唯一来源**（manifest 不重复声明，避免双源）

---

## 待用户批改的确认点

**已确认（用户 2026-08-28 批改）**：
- ✅ B6 预览 = **真实内容**（当前 AGENTS.md 实际内容，高亮指纹段、滚动到指纹）
- ✅ 重启/终止 = **Agent 本身**（不是 PID 级）；**可选项**；插件不支持 → 不显示按钮；自动安装后不支持自动重启 → 弹提示手动重启
- ✅ 首次弹窗与加号弹窗内容相同，**仅呈现不同**（一个背景全屏一个弹窗）
- ✅ 已添加 Agent 记录表放 **central 侧**（`~/.openboss/` 状态文件）
- ✅ Query/进程发现 **砍掉**（在线/本机/远程全走 eye 汇报；FindPIDs 仅为 Restart/Terminate 内部实现）
- ✅ operator.Agent 归类通过
- ✅ G 章详情弹窗 = **方案甲**（只显示当前 Agent，不列同分类其他 Agent）

**待确认**：
1. I 章 operator.Agent：目录结构（包名 `operatoragent`）、Operator 接口、工具归类、能力矩阵（opencode/openclaw 有 restart，workbuddy/chatgpt 留空；query 全有）—— 是否同意？
2. G 章：详情弹窗是「只显示当前 Agent」（甲）还是「显示所属分类全部 Agent 行」（乙）？（用户表示没懂此问题，需重新解释）
3. 预览/更新按钮、移除按钮的位置细节：详情弹窗布局（左下重装 / 右下重启终止 / MD 行位置 / 移除按钮在哪）是否有指定顺序？
4. 「安装到本机」步骤列表判定与 `InstallGuideModal` 自动模式步骤表共用同一份 manifest ops + 状态列？（默认共用）
5. F 章原方案已并入 I 章（能力矩阵替代 manifest 声明为按钮显隐唯一来源）—— 确认这样收敛？

---

## 实现阶段验收对照（实现时逐条勾选）

- [ ] A1–A6 侧边栏 hover 设置 / 详情弹窗布局 / 加号入口
- [ ] B1–B6 Agent MD 三态 + 预览 + 更新 + 远程提示
- [ ] C1–C6 记录驱动展示 + 激活 + 移除
- [ ] D1–D3 首次空状态中心弹窗
- [ ] E1–E4 安装弹窗 + 步骤状态 + 下载确认
- [ ] I1–I4 operator.Agent 目录 + Operator 接口 + 能力矩阵 + 注册表
- [ ] H1–H5 manifest 卸载 op + 旧版卸载 + 备份原子 + 更新版本