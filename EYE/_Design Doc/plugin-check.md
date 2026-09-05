# OpenBoss EYE 插件检查（plugincheck）

> **当前状态：已实现。** `EYE/_source/plugincheck.ts` 是三个不变量的权威检查器，所有 EYE 宿主包（opencode、openclaw、workbuddy、chatgpt）统一接入。

## 1. 目的与范围

EYE 重构的核心约束是「共享一份规范源，宿主只允许差异在固定的位置」。plugincheck 用**纯静态文件比对**守护这三条约束，不执行宿主的任何业务代码，也不写任何文件：

- 不依赖宿主 SDK，因此对新宿主零门槛；
- 不 import 宿主实现，因此不会被宿主代码的运行时问题干扰判定；
- 输出逐条 `[ok]` / `[FAIL]` 与违规原因，退出码直接可用作 CI 门禁。

plugincheck 是**检查器**，不是修复器。它发现漂移时不自动覆盖，只报告并指出正确做法（改 `_source` 后重新 sync）。

## 2. 三个不变量

| # | 不变量 | 含义 | 违反时的修复方式 |
| --- | --- | --- | --- |
| 1 | **sub-function 同名** | 包内 `sub-function/` 目录的文件集合必须恰好等于 `_source/sub-function/` 的固定清单（八个固定能力文件，外加共享的 `contract.ts`、`errors.ts`、`agents-md.ts`、`agent-md-path.ts`）。不允许缺文件、不允许额外文件、不允许改名 | 缺：按固定名补齐实现；多：删除或移走；改名：改回固定名 |
| 2 | **共享模块一致** | 包内 `manager.ts`、`protocol.ts`、`session-lifecycle.ts`、`identity-instance.ts`、`tools/boss-stop.ts`、`tools/boss-progress.ts`、`sub-function/contract.ts`、`sub-function/errors.ts`、`sub-function/agents-md.ts`、`manifest/manifest-schema.ts`、`manifest/compose-manifest.ts`、`pairing/by-host.ts`、`pairing/by-pid.ts` 必须与 `_source/` 对应文件**逐字节相同** | 在 `_source/` 修改后 `bun run scripts/sync-source.ts` 同步，绝不手改包内副本 |
| 3 | **manifest 取自 source** | 包内 `manifest.json` 必须等于「共享 base + 该 Agent 覆盖」组合出的结果；且共享字段（`version`、`pluginDir`）只能由 `_source` 定义 | 增删改字段一律改 manifest 源（`_source/manifest/manifest-source.ts` 的共享部分，或宿主 manifest-source.ts 的 Agent 部分），重新 `bun run build` 生成 |

### 2.1 sub-function 固定清单（不变量 1）

与 `EYE/_Design Doc/Architecture.md` §2 完全一致：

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

另允许 `contract.ts`、`errors.ts`、`agents-md.ts`、`agent-md-path.ts`（共享/宿主配置文件，由不变量 2 管理的除外）。宿主实现同名同形：导出 `capability`（含 `name`/`event`/`file`）与具名执行函数（ctx-first 签名），不支持的能力返回稳定的 `unsupported` 结果。

### 2.2 共享模块清单（不变量 2）

与各包 `scripts/sync-source.ts` 的拷贝清单保持一致，两个地方需要同步维护：

```text
manager.ts
protocol.ts
session-lifecycle.ts
identity-instance.ts
tools/boss-stop.ts
tools/boss-progress.ts
sub-function/contract.ts
sub-function/errors.ts
sub-function/agents-md.ts
manifest/manifest-schema.ts
manifest/compose-manifest.ts
pairing/by-host.ts
pairing/by-pid.ts
```

注意 `manifest/manifest-source.ts` **不在**清单里——它是宿主文件，由每个 Agent 自己维护（见 §5）。

### 2.3 manifest 组合（不变量 3）

```text
共享 base（_source/manifest/manifest-source.ts）
      +
Agent 覆盖（<pkg>/src/manifest/manifest-source.ts 的 agentManifestOverrides）
      ↓  composeAndVerify（含版本 pin 自 <pkg>/src/version.ts）
静态 manifest.json
```

组合为浅覆盖语义：覆盖里出现的键整体替换 base 的值（数组/对象不合并）。plugincheck 对 `manifest.json` 做结构深比较（`undefined` 键视为不存在，与 JSON 序列化语义一致），一个字段差都会报告具体路径。

额外检查：宿主 `baseManifestSource` 的共享字段（`version`、`pluginDir`）必须等于 `_source/manifest/manifest-source.ts`。共享字段只允许在 `_source` 修改，宿主只能扩展自己的字段（如 `homeCandidates`）。

## 3. 用法

```text
bun run <eyeRoot>/_source/plugincheck.ts <packageRoot> <srcDir> [--strict-missing-manifest]

例（从包内执行）：
  bun run ../_source/plugincheck.ts . src
  bun run ../_source/plugincheck.ts . src --strict-missing-manifest
```

| 参数 | 说明 |
| --- | --- |
| `<packageRoot>` | 宿主包根目录（含 `manifest.json`、`plugin/` 负载、`scripts/`） |
| `<srcDir>` | 包内源码目录（`manager.ts`、`sub-function/`、`manifest/` 所在），如 `src` |
| `--strict-missing-manifest` | `manifest.json` 缺失时从警告升级为失败（构建末尾使用） |
| `--bump` | 自动提升该 Agent 的补丁号 z（见 §9 版本纪律） |

退出码：`0` 全部通过；`1` 存在违规；`2` 参数/flag 用法错误。

## 4. 运行时机

plugincheck 通过各包 `package.json` 的 scripts 统一接入，因此每次构建、测试、类型检查都会自动执行：

| 脚本 | 执行顺序 | 说明 |
| --- | --- | --- |
| `bun run check` | plugincheck（普通模式） | 手动随时检查 |
| `bun run test` | **check → sync → bun test** | 测试前先验证不变量 |
| `bun run typecheck` | **check → sync → tsc --noEmit** | 类型检查前先验证不变量 |
| `bun run build` | **check → sync → 构建负载 → build-manifest → check --strict** | 开头普通模式，**末尾严格模式**验证新生成的 manifest.json |
| `bun run manifest` | check → sync → build-manifest | 只重新生成 manifest.json |

### 4.1 为什么 check 在 sync 之前

`sync-source.ts` 会把 `_source` 的共享文件**静默覆盖**进包内。如果 check 排在 sync 之后，人工在包里手改共享模块的行为会被无声吞掉，漂移永远不会被发现。check 前置能：

- 拦截「包内副本与 `_source` 不一致」的提交状态（连陈旧副本一并拦截，促使提交时保持一致性）；
- 给出明确指引：`differs from _source (hand-edit? fix in _source, then re-sync)`。

代价是有意的：每次修改 `_source` 后，需要先手动 `bun run scripts/sync-source.ts` 再跑 test/build；否则 check 会因副本陈旧而报错，这正是「提交时副本与 _source 一致」的纪律提醒。

## 5. 宿主文件与共享文件的边界

| 文件 | 归属 | 来源 |
| --- | --- | --- |
| `manager.ts` / `protocol.ts` / `sub-function/contract.ts` / `manifest/manifest-schema.ts` / `manifest/compose-manifest.ts` | 共享 | `sync-source.ts` 从 `_source/` 拷贝，不得手改 |
| `src/manifest/manifest-source.ts` | 宿主 | 手写：`baseManifestSource`（共享字段必须与 `_source` 一致 + 自身 `homeCandidates`）与 `agentManifestOverrides` |
| `src/version.ts` | 宿主 | 手写：`EYE_VERSION`（manifest 版本 pin 与安装检测正则都指向它） |
| `src/sub-function/` 八个实现文件 | 宿主 | 手写：固定名、固定形状；能力不支持时返回稳定 `unsupported` |
| `src/openboss-EYE.ts`、事件转换、适配器、tools | 宿主 | 手写：唯一的宿主差异位置 |

## 6. 新宿主接入步骤

1. 按 `EYE/opencode/` 的布局创建包：`package.json`、`tsconfig.json`、`scripts/sync-source.ts`、`scripts/build-manifest.ts`、`src/`。
2. `package.json` 写入统一脚本（`<srcDir>` 按宿主实际布局传参，如 `src`）：

   ```json
   "check": "bun run ../_source/plugincheck.ts . src",
   "build": "bun run ../_source/plugincheck.ts . src && bun run scripts/sync-source.ts && <构建宿主负载> && bun run scripts/build-manifest.ts && bun run ../_source/plugincheck.ts . src --strict-missing-manifest",
   "typecheck": "bun run ../_source/plugincheck.ts . src && bun run scripts/sync-source.ts && tsc --noEmit",
   "test": "bun run ../_source/plugincheck.ts . src && bun run scripts/sync-source.ts && bun test"
   ```

3. 完成宿主实现后，依次运行 `check` → `typecheck` → `test` → `build`，全部通过即视为接入完成。

## 7. 与 sync-source.ts 的维护约定

`SYNCED_FILES`（plugincheck 内部清单）与各包 `scripts/sync-source.ts` 的拷贝清单必须保持一致，两者任一新增/移除共享文件时同步修改。`FIXED_SUB_FUNCTIONS` 与 `EYE/_Design Doc/Architecture.md` §2 的八个固定文件名一致，改名必须同步两处。

## 8. 判定输出示例

```text
[ok]   sub-function parity: expected get-session-info.ts, ... (source has 12 files)
[FAIL] sync: manager.ts identical to _source — differs from _source (hand-edit? fix in _source, then re-sync)
[FAIL] manifest: manifest.json matches the composed source manifest — diff: .detect.versionRegex "x" vs "y" — change fields in the manifest sources, never manifest.json
[FAIL] manifest: shared fields match _source — host base has version=0.2.0 — change shared fields in _source/manifest/manifest-source.ts only
plugincheck: opencode: 3 violation(s)
```

`manifest.json` 缺失时：普通模式输出 `[ok]` 警告（提示重新 build），严格模式（`--strict-missing-manifest`）输出 `[FAIL]`。

## 9. 版本纪律（不变量 4）

版本号采用 `x.y.z`，所有权分开：

- **`x.y` 归 `_source`**：定义在 `EYE/_source/manifest/manifest-source.ts` 的 `EYE_MAJOR_MINOR`。共享协议、能力契约、共享模块发生变更时在此提升，**所有 Agent 必须同步**（plugincheck 强制：Agent 版本的 x.y 不等于 source 的 x.y 时直接 `[FAIL]`，只能在 `_source` 修改，不允许单个 Agent 擅自升 x.y）。
- **`z` 归单个 Agent**：定义在 `<pkg>/src/version.ts` 的 `EYE_VERSION`（完整 `x.y.z` 字面量，第三段即 z）。该 Agent 的实现变更（sub-function、适配器、tools、宿主入口）只提升 z。

每次执行 plugincheck 都会输出当前版本快照并提示：

```text
[ok]   version: source x.y=0.1 agent=0.1.0 (z=0)
[hint] 若 opencode 有本包改动，请用 --bump 提升 z（当前 z=0）；x.y 只允许在 _source 修改
```

### 9.1 自动提升 z（--bump）

`--bump` 是 plugincheck 唯一的写操作（默认纯检查无副作用）：

```text
bun run ../_source/plugincheck.ts . src --bump
```

它执行：`z+1`（按 source 的 x.y 对齐）→ 改写 `<pkg>/src/version.ts` 的 `EYE_VERSION` → 按 manifest 源重新生成 `manifest.json` → 继续跑完整的不变量检查。多 Agent 各自独立 bump，互不影响。

### 9.2 什么时候该 bump

- 改动了 `src/` 里任何本 Agent 文件（sub-function、适配器、tools、入口、manifest-source 的 Agent 部分）→ 升 z。
- 改动了 `_source/`（manager/protocol/契约/manifest-schema/compose）→ 这些变更对所有 Agent 生效。场景分两种：仅内部行为修正而协议不变 → x.y 不变，各 Agent 检出后各自 `--bump`；协议/能力契约变更 → 提升 `EYE_MAJOR_MINOR`（x.y），各 Agent 同步。
- z 提示是软的（不影响退出码），x.y 失配是硬的（`[FAIL]`）。
