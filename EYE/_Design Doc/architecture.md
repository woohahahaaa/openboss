# OpenBoss EYE 架构

> **当前状态：已实现。** opencode 宿主已完成迁移并全绿（测试/类型检查/构建），openclaw、workbuddy、chatgpt 宿主迁移在 EYE/<agent>/ 下进行。共享源位于 `EYE/_source/`（manager、protocol、sub-function 契约、manifest 组合），`EYE/_source/plugincheck.ts` 守护三项不变量（sub-function 同名、共享模块与 _source 一致、manifest.json 由 source 组合生成）。迁移期的旧实现已移入 `_legacy/` 存档（installer 跳过下划线前缀目录，不再参与扫描），仅供查阅。

本文描述已确认的未来架构，不表示任何实现已经存在，也不涉及 `_legacy/` 存档中的旧实现。

## 1. 目标与边界

EYE 是 OpenBoss Agent 集成插件的名称。每个 Agent 宿主通过一个配对的 openboss-EYE（paired）实例接入 Center。迁移期的旧实现已移入 `_legacy/` 存档，不再参与扫描或运行。

新增 Agent 时，未来设计只要求：

1. 增加 Agent 专用入口，让 Agent 接入 EYE。
2. 复用共享的 `manager`，负责与 Center 通信和编排。
3. 按能力实现 Agent 专用的 `sub-function/` 文件。

共享行为来自单一源文件。依赖 Agent SDK、生命周期、会话模型或传输方式的部分，留在明确的 Agent 适配位置。

## 2. 固定命名

| 概念 | 名称 |
| --- | --- |
| 新插件概念 | EYE |
| 共享源目录 | `_source/` |
| Agent 专用入口 | `openboss-EYE.ts` |
| 共享编排模块 | `manager.ts` |
| 可选兼容模块 | `translator.ts` |
| Agent 专用动作目录 | `sub-function/` |

所有支持的 Agent 使用以下固定文件名和相同相对路径：

```text
get-session-info.ts
get-session-message.ts
get-user-message.ts
get-agent-message.ts
send-message.ts
send-abort.ts
set-agent-md.ts
check-agent-md.ts
```

能力不完整的 Agent 仍应提供 manager 需要的固定文件；不支持的动作由对应文件返回明确的 `unsupported` 结果。提供同一能力时，文件名和相对路径必须相同，只有具体实现不同。若未来确实要在构建时移除某个动作，必须同步修改该 Agent 的 manager 构建入口，不能依赖缺失的静态 import。

## 3. 主要运行路径

`openboss-EYE.ts` 是唯一的运行时入口。它导入已经写好的 `manager.ts` 并启动、调用它。它不生成代码，也不创建或注入 manager、translator。

主要路径严格如下：

```text
Agent 软件
  ↕
openboss-EYE.ts
  ↓ import 并调用
manager.ts
  ↓ import 并调用
sub-function/
  ↓
Agent 软件

manager.ts ↔ OpenBoss Center
```

因此，`manager.ts` 直接导入固定相对路径下的 `sub-function/` 实现；这些固定文件必须在最终 Agent 包中存在，能力是否可用由其返回结果和能力契约决定。manager 不依赖 OpenCode、OpenClaw、WorkBuddy 或 Codex API。

## 4. 各模块职责

### 4.1 `openboss-EYE.ts`

该文件因 Agent 而异，是 Agent 软件与 EYE 的唯一运行时入口，负责：

- 向 Agent 宿主注册 EYE。
- 接收宿主生命周期回调和原始事件。
- 导入并调用 `manager.ts`。
- 在确有需要时，导入并调用可选的 `translator.ts`，把原始宿主事件转换成 manager 能接收的标准事件。
- 处理启动和停止入口。

其中不包含通用的 Center 通信算法，也不生成运行时代码。

### 4.2 `manager.ts`

这是所有 Agent 共享的 Center 通信和编排层，负责：

- 连接 Center，注册 EYE 身份。
- 维护心跳和重连。
- 接收 Center 命令并路由到对应的 `sub-function/`。
- 接收 Agent 标准事件并报告给 Center。
- 匹配请求和响应，处理超时、取消、确认和幂等性。
- 报告成功、失败、不支持的能力和断连。

### 4.3 可选的 `translator.ts`

`translator.ts` 不是 manager 到 `sub-function/` 链路中的模块。它只由 `openboss-EYE.ts` 在宿主发送原始事件或 Hook 数据、且这些数据需要转换时导入和使用。

唯一的可选路径是：

```text
Agent 原始事件 → openboss-EYE.ts → 可选 translator.ts → manager.ts → Center
```

如果宿主事件已经符合标准格式，则不需要 `translator.ts`。Center 发出的正常 get/send 命令不经过 translator，而是由 manager 直接调用固定相对路径的 `sub-function/`。

### 4.4 `sub-function/`

这些是 Agent 专用的小型动作文件，直接调用 Agent 软件。标准文件名及含义如下：

| 文件 | 含义 |
| --- | --- |
| `get-session-info.ts` | 获取会话常规数据（会话/列表/状态） |
| `get-session-message.ts` | session 侧生命周期事件（stop/idle/abort/deleted）的截取归档（subFunction 监控表 session 列） |
| `get-user-message.ts` | 用户侧消息（用户输入文字/命令）的截取归档（subFunction 监控表 user 列） |
| `get-agent-message.ts` | Agent 侧消息（输出文字/工具调用）的截取归档（subFunction 监控表 agent 列） |
| `send-message.ts` | 向 Agent 注入消息（提醒/测试消息等，Center 主动发起） |
| `send-abort.ts` | 发送停止会话的命令 |
| `set-agent-md.ts` | 写入 AGENTS.md 指纹块 |
| `check-agent-md.ts` | 校验 AGENTS.md 指纹块 |

`get-user-message` / `get-agent-message` / `get-session-message` 是截取/归档型：事件由插件事件钩子截获后写入共享归档，execute 从归档读取返回，Center 不主动拉取。`send-message` / `send-abort` 是命令型：Center 主动发起。

发送成功只表示 Agent 已接受或确认该命令，不表示下游任务已经全部完成。

## 5. 能力契约

不同 Agent 支持的动作不完全相同。未来的 manager 使用明确的能力契约，调用固定文件后根据结果识别能力是否支持。能力示例包括：

```text
get.session_info
get.session_message
get.user_message
get.agent_message
send.message
send.abort
set.agent_md
check.agent_md
```

不支持的动作必须返回带原因的稳定 `unsupported` 结果，不得假装成功、伪造数据或静默跳过，也不得把永久不支持与暂时断连混淆。

## 6. 共享 manager 的源文件与打包

`_source/manager.ts` 是 manager 的规范源文件。每次构建某个 Agent 的安装包时，都把它复制或打包到该 Agent 包中，并放在与 `sub-function/` 相同的相对位置。它不会按 Agent 手工重写。

因此，包内的 `manager.ts` 可以直接导入固定相对路径下的 `sub-function/`。最终产物可以保留多个模块，也可以在宿主要求时打包为单个运行文件，但源文件职责仍保持清晰。

未来建议的源布局如下：

```text
EYE/
  _source/
    manager.ts
    translator.ts
    sub-function/
      get-session-info.ts
      get-session-message.ts
      get-user-message.ts
      get-agent-message.ts
      send-message.ts
      send-abort.ts
      set-agent-md.ts
      check-agent-md.ts
    manifest/
      manifest-source.ts
      compose-manifest.ts
      manifest-schema.ts
  <agent>/
    openboss-EYE.ts
    manager.ts
    translator.ts       # 仅在需要转换时存在
    sub-function/
    manifest.json
```

## 7. Manifest 设计

当前 Center 消费静态的 `EYE/*/manifest.json`（迁移期存档的旧版位于 `_legacy/*/manifest.json`，installer 跳过下划线前缀目录，不再参与扫描）。安装器 manifest 仍应是静态文件，安装期间不执行 TypeScript。

未来需要区分三层：

1. `_source/manifest`：带类型的规范源和共享默认值。
2. 生成的 OpenBoss 安装器 `manifest.json`：供 Center 使用的完整静态文件。
3. Agent 自身的运行时 manifest：遵循 OpenClaw、Codex 等宿主各自的 schema。

建议流程：

```text
基础 manifest 源
        +
Agent 专用覆盖
        ↓
组合
        ↓
校验
        ↓
生成静态 manifest.json
```

组合应返回新值，不原地修改共享对象。每个 Agent 可以提供自己的版本和操作列表，覆盖规则必须明确，生成结果必须确定，并由 Center 的真实加载器检查引用文件是否存在。

## 8. 宿主差异与旧版存档（_legacy）

当前目标宿主的加载方式不同：

- OpenCode 在宿主进程中加载 JavaScript 或 TypeScript 插件。
- OpenClaw 加载已构建的 JavaScript 插件包。
- WorkBuddy 适合通过 MCP、Hook 或外部 Node 进程集成。
- ChatGPT/Codex 适合通过 Skills、MCP、Hook 和资源打包，JavaScript 作为 MCP server 或 Hook 进程运行。

共同契约是 EYE 与 Center 之间的协议，以及 manager 和 Agent 专用动作之间的固定约定，不是假定所有宿主使用相同的加载器。

EYE 是唯一主路径：每个宿主通过一个配对的 openboss-EYE（paired）实例接入 Center，身份字段统一为 eye 命名（如 `EyeID`、`eyeInstanceID`），回调路径为 `/api/eye/hook`，installer 根目录为 EYE 根（环境变量 `OPENBOSS_EYE_DIR`）。迁移期的旧实现统一移入 `_legacy/` 存档（installer 跳过下划线前缀目录），不再参与扫描、检测或安装，仅保留可读参考，不保留任何运行或兼容入口。

## 9. 未来迁移顺序

以下只是未来工作顺序：

1. 冻结当前 Center、EYE 和 manifest 的可观察行为。
2. 定义共享协议、传输、生命周期和 manager。
3. 定义固定的 `sub-function/` 文件及能力契约。
4. 迁移一个受控宿主，并验证 import、打包和运行路径。
5. 为支持、不支持、断连、超时、取消和确认操作增加契约测试。
6. 实现带类型的 manifest 组合和确定性生成。
7. 按各宿主差异迁移其入口，全部收敛到配对的 openboss-EYE。
8. 所有支持的安装完成升级并验证后，把旧实现移入 `_legacy/` 存档（installer 跳过下划线前缀目录）。

## 10. 设计规则

- `openboss-EYE.ts` 是唯一运行时入口，只导入并调用已写好的模块。
- manager 直接导入并调用固定相对路径的 `sub-function/`。
- translator 是仅用于原始宿主事件转换的可选模块，不在 manager 到 sub-function 的链路中。
- `_source/manager.ts` 是唯一规范源，按 Agent 构建复制或打包，不手工改写。
- 所有 Agent 使用相同的 sub-function 文件名和相对路径，支持能力可以不同。
- Center 安装静态 manifest，不在安装期间执行 TypeScript。
- 旧实现仅存于 `_legacy/` 存档，installer 跳过下划线前缀目录，不作为运行或兼容入口。
