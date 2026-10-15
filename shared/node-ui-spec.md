# 节点 UI 规范（@ui 新 UI 模型）

节点 = **Go 函数 + 注释里的 `@ui {…严格 JSON…}`**。扫描器只抽注释文本并
`JSON.parse`（永不执行函数），校验通过后把 `@ui` 原样下发成扫描 JSON；渲染器
按扫描数据渲染卡片：不认识的 component 画报错块，**没有其它兜底**（没有
按类型猜控件、没有按节点名特判；唯一的例外见 §9.7 的极老快照平铺兜底）。

- `@role` / `@triggerkind` / `@periodparam` 是**执行/身份元数据**（函数注释里的
  独立注解），不进 `@ui`。
- 引擎只认 `params` 的名字（配置值按名绑定、按名取值）。`layout` / `groups` /
  `showIf` 是**纯视图数据**：改它们不改引擎语义。

## 1. 模型图

```
                    ┌───────────────────────────────────────────────┐
  Go 函数签名 ──────►│ params（数据/绑定层）                          │──► 引擎按参数名取值执行
                    │   name / type / role / help / enum / promote  │
                    └───────────────────────────────────────────────┘
  @ui {…} ──扫描器──►│ layout + groups + showIf（视图层，纯数据）      │──► 渲染器按数据渲染（无兜底）
   (注释文本)         │   元素 = {key, component, props…, showIf}      │
                    │   组   = {row | lines, addLabel, addStart, …}  │
                    └───────────────────────────────────────────────┘
  旧字段 widgets / parts：**已删除**——扫描器不再接受这两个键（声明它们会因
  未知键让整个扫描失败、节点不上架），前端也没有对应分支；没有 layout 的
  极老快照（历史画布）只有一条极简兜底：按参数声明顺序平铺渲染。
```

数据流：画布把控件值按元素 `key` 收进节点实例的 `values`（键 = 参数名），
调用节点时按 `params` 名绑定给函数——**元素 key 就是参数名的拼写检查**。

## 2. 顶层字段总表

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `name` | string | 否 | 卡片显示名；缺省回落函数名 |
| `description` | string | 否 | 卡片简介 |
| `params` | `Param[]` | 否 | 数据/绑定层。`{name,type,hasDefault,defaultText,role,help,enum,promote}`；`role` 只认 `in`/`config` |
| `outs` | `{name,help}[]` | 否 | 出口声明（引擎路由锚点名）；有 `outs` 时出口锚点是 `out:<name>`，没有时是 `out` |
| `hidden` | bool | 否 | 面板隐藏（扫描保留、添加菜单不展示） |
| `promote` | string[] | 否 | 参数上浮到父级容器面板（只上浮一层） |
| `layout` | 行数组 | 否 | **UI 模型**：卡片内容与顺序，见 §3 |
| `groups` | `{组名: 组}` | 否 | **新 UI 模型**：可增删行的组声明，见 §5 |

`@ui` 是严格契约：JSON 必须是标准 JSON 对象（未知键、类型不符都报错）；
`params` 名必须出现在函数签名里。**错一条整个扫描失败、节点不上架**，错误带
`文件#函数` 与原因（`scripts/check.sh` 的裁判步骤直接跑扫描）。

## 3. 元素字段

`layout` 是**行数组**：一行 = 并排元素数组 `[元素, …]`，或 repeat 行
`{"key": 目标参数, "repeat": 组名}`（见 §5）。行不许为空。**layout 完整**：
每个 `params` 参数恰好出现一次（控件、输入口或 repeat 目标）；声明了 `outs`
的节点每个出口也要出现一次——渲染器没有兜底，漏掉 = 卡片上不存在该控件/锚点。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `key` | string | 是 | 元素 key。顶层：控件/输入口 = `params` 里的参数名，出口 = `outs` 名（无 `outs` 时自由，如 `out`/`other`）；组行：数组元素字段名。**同一作用域内恰好出现一次** |
| `component` | string | 是 | 组件目录（§4）里的组件名；目录之外一律报错 |
| `showIf` | 条件对象 | 否 | 纯视图条件（见下） |
| `align` | string | 否 | 行内对齐：`left`/`center`/`right`（§3.1）。**不写 = 现状** |
| `width` | string 或数字 | 否 | 行内宽度：`auto`/`fill`/正数（px）（§3.1）。**不写 = 现状** |
| `props…` | 见 §4 | 组件声明 | **只许目录声明的 prop，多写一个报错**；必填 prop 缺失/类型不符也报错 |

`showIf` 恰好一个运算符，且只许引用**同一作用域**（顶层 layout，或所在组的
行模板 `row`/`lines`——跨行也可引用）里的另一个元素 `key`：

```json
{"key": "createIfMissing", "equals": "true"}
{"key": "mode", "in": ["快速", "完整"]}
```

纯视图语义：**只控制显示/隐藏**——不改变值、不清空值、不删线、不触发任何
逻辑；已存值与已连的线保持原样（只是元素不渲染）。比较值一律按字符串比
（布尔参数的值文本是 `"true"`/`"false"`）。

### 3.1 行内排列：`align` / `width`（所有组件通用，可选）

每个元素都可以声明它在**行内**的对齐与宽度。两个字段都是**可选**的排列提示，
**不写 = 现状**——渲染与历史卡片完全一致（同排格子等分整行、内容贴边）；只有
需要特殊排列时才在这个元素的 JSON 里加上。取值严格校验（§9.2）：写错值
（如 `"align": "up"`、`"width": 0`）整节点不上架。

| 字段 | 取值 | 不写（默认） | 说明 |
|---|---|---|---|
| `align` | `"left"` / `"center"` / `"right"` | 现状：出口/输出格（`output`、`port dir=out`）内容贴右，其余贴左 | 元素在行内的水平对齐。`center` = 内容居中；`right` = 内容贴右，并把**该元素起**整段往右推（配 `width` 把元素靠到行尾） |
| `width` | `"auto"` / `"fill"` / 正数（px） | 现状：与同排格子等分整行 | 元素在行内的分宽。`auto` = 按内容宽；`fill` = 撑满剩余空间；数字 = 固定宽度（px，不伸缩） |

语义要点：

- **只动排列，不动语义**：不改变值、不删线、不影响引擎（同 §8.①的桥）。
- **连线锚点不漂移**：`port`/`output` 的 handle 始终贴所在格子的边缘（行的
  首/末格即卡片外边框）；`align` 只移动文字/控件的位置。
- **`width` 是格级分宽**：同一行里写了的格按声明值排，没写的照旧等分；`fill`
  与不写同为「参与行内分配」，写它是为了与 `auto` 成对、语义明确。
- 对任何 component 都合法（`divider` 这类满宽元素写 `width` 意义有限，但不算
  错）；组行模板里的元素同样可用。

一行两个 `output` 一左一右（左格声明贴左、右格声明贴右）：

```json
[
  {"key": "hit", "component": "output", "label": "命中", "type": "JSON", "align": "left"},
  {"key": "other", "component": "output", "label": "其他", "type": "JSON", "align": "right"}
]
```

一个 `text` 撑满剩余空间、一个按钮式固定宽（96px、贴右）：

```json
[
  {"key": "summary", "component": "text", "label": "摘要", "width": "fill"},
  {"key": "out", "component": "output", "label": "输出", "type": "JSON", "width": 96, "align": "right"}
]
```

### 3.2 格子通用行为（所有组件、所有行模板同一套）

渲染器对**每一个格子**（顶层行与组行模板都算）有一致的行为，不需要、也不许在
`@ui` 里逐节点声明：

| 行为 | 说明 |
|---|---|
| 统一最小宽度 | 每个格子有同一份 `min-width`（48px）：行内挤压时格子不会缩成一条，控件始终可点可读；固定 `width` 的格子照旧不伸缩 |
| 超宽省略号 | 单行文本一律省略号截断（label / 端口名 / 出口名；值控件在框内截断——Chrome 下 `text-overflow: ellipsis` 同样生效） |
| 悬停全值 | 值控件的完整值挂在控件容器的 `title` 上：值再长，悬停即可读到全值；label 的 `title` 仍是参数说明（`help`，缺声明回落 key） |
| 格内锚点（可选） | 渲染器可以在格子内部渲染一个「格内锚点」，位置对所有行模板统一：**值控件在标签行行首（与 label 同排）、没有标签行的组件在格内右上角**。行内编号条目的编号角标（① ② …）与外接输入口就走它——口与角标属于该格，不再挤在条目行最左 |

要点：这三条都是**渲染器行为**，不是 `@ui` 字段——写不写 layout 都一样生效；
静态文案（`h1`/`h2`）是内容不是标签，仍按原样换行、不截断。

## 4. 组件目录（总表）

所有元素都还有公共字段 `key` / `component` / `showIf` / `align` / `width`
（后两个是行内排列，见 §3.1）。下表「props」列即该组件允许的全部 prop：
**必填的加粗**，其余可省；写表外的 prop 报错。

| component | props | 绑定 | 说明 |
|---|---|---|---|
| `h1` | **text** | — | 一级标题 |
| `h2` | **text** | — | 二级标题 |
| `divider` | — | — | 分隔线（区块之间的强分隔） |
| `divider-weak` | — | — | 弱分隔线（极细、低对比的横线，区块**内**的轻分隔；强分隔用 `divider`） |
| `text` | **label**、placeholder、default | 配置参数 | 单行文本输入 |
| `textarea` | **label**、placeholder、default、rows | 配置参数 | 多行文本输入（`rows` 数字） |
| `number` | **label**、placeholder、default、min、max | 配置参数 | 数字输入（`default`/`min`/`max` 是 JSON 数字） |
| `switch` | **label**、default | 配置参数 | 开关（`default` 布尔） |
| `dropdown` | **label**、**options**、default | 配置参数 | 下拉（`options` 非空字符串数组；`default` 必须在 options 里） |
| `json` | **label**、placeholder、default | 配置参数 | JSON 编辑 |
| `file` | **label**、accept | 配置参数 | 文件选择（`accept` 如 `.json`） |
| `port` | **label**、**dir** | 输入口 / 出口 | 连线锚点；`dir` = `in`（输入口，key 必须是输入参数）或 `out`（出口，同 output 但无 type） |
| `output` | **label**、**type** | 出口 | 出口行；`type` 是显示类型（`JSON`/`数组`/`文本`/`整数`…） |

prop 值类型：字符串 = label/placeholder/default(text·textarea·json)/text/
type/accept/dir；数字 = rows/min/max/default(number)；布尔 = default(switch)；
字符串数组 = options。

绑定硬规则（顶层作用域）：

- 控件组件（text/textarea/number/switch/dropdown/json/file）的 key 必须是
  `params` 里的**配置参数**（role=config，或按旧口径「无 role 且有默认值」）；
  输入参数只能当输入口，不能当文本框。
- `port`（dir=in）的 key 必须是**输入参数**（role=in，或按旧口径「无 role 且
  无默认值」）。
- `output` / `port`（dir=out）的 key：声明了 `outs` 的节点只许用声明名，且每个
  out 必须出现一次；没有 `outs` 的节点自由（动态出口，如 Condition 的
  `other`/分支）。
- 组行里的控件/输入口绑的是**数组元素字段**（自由 key）；组行里不允许
  `output`（分支出口由画布按行渲染，见 §8）。
- 连线锚点（`port` / `output`）**独占一行**时 handle 落在卡片外边框上：行首格的
  输入口锚左外边框、行末格的出口锚右外边框，垂直对齐所在行（渲染器把首/末格的
  行内边距吃掉）。与别的格并排时 handle 贴自己那一格的边——所以一个口一行。

## 5. 组字段总表与 repeat 行

`groups` 是「可增删行的组」声明：组名 → 组对象。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `row` | 元素数组 | 与 `lines` 二选一 | 行模板（非空）。**单行写法** = `lines: [row]`，旧声明照旧 |
| `lines` | 元素数组的数组 | 与 `row` 二选一 | **多行行模板**：每行一个非空元素数组；行内元素并排、行与行上下堆叠（间距风格），一行一个语义块（如「字段+操作符」/「比较值整行宽」） |
| `addLabel` | string | 是 | 新增行按钮文案 |
| `addStart` | bool | 否 | 默认 false；true 时组首另有新增按钮（unshift） |
| `removable` | bool | 否 | 默认 false；true 时行可删（✕） |
| `rowLabel` | string | 否 | 行内行级按钮里的**名词**（缺省「行」）：`＋<名词>` = 在本行后插一行、`✕删<名词>` = 删本行（`removable` 时） |
| `itemLabel` | string | 否 | 行内条目按钮里的**名词**（缺省「条目」，只有分支组有条目）：`＋<名词>` = 本行加一条、`✕删<名词>` = 删这一条 |

行内按钮**一律带文字**：名词取 `rowLabel`/`itemLabel`，`＋`/`✕删` 由渲染器拼上；
不留光秃秃的图标、也不出现两个只差名词的加号并排（`＋条件` 与 `＋分支` 各指什么，看字面即知）。

行模板的两种写法二选一（都缺、都写都报错）；**作用域是整份行模板**：`key` 在
组里恰好出现一次（跨行也算），`showIf` 可引用同一组里**任意一行**的元素。

### 5.1 组行渲染（通用：普通组与分支组同一套）

渲染器对**每一个组行**有一致的行为（不在 `@ui` 里逐节点声明，也不需要局部
样式）：

| 位置 | 渲染 |
|---|---|
| 行标签 | 行 key（`rules[0]`）**独占一行**（行首，低对比等宽小字）——不与模板格子挤在一行 |
| 行分隔 | 行与行之间一条**贯穿卡片宽度的分割线**（吃掉行内边距，整行满宽；组区块上下边线同一观感） |
| 行内条目 | 分支组（行模板带编号段格子）：每个条目按模板行排开——编号角标与外接输入口在该条目「比较值」格的格内锚点（见 §3.2） |
| 条目动作 | 条目自己的动作行（`✕删<itemLabel>`，分支组）——不挤在该条目最后一个控件旁边 |
| 行动作 | 行自己的动作行：`＋<itemLabel>`（本行加一条，分支组）/ `＋<rowLabel>`（本行后插一行）/ `✕删<rowLabel>`（删本行） |
| 分支出口 | 分支组：出口行（`out:<行名>` + 分支名）独占一行，在行动作之后——handle 贴卡片右外边框 |
| 组尾 | `addLabel` 按钮（push）照旧；`addStart` 的组首 ＋ 照旧 |

模板行按 `lines` 原样上下排开（一行一个语义块）；行标签、动作行、出口行与
分割线都是**渲染器行为**，写在模板里的格子只管自己那一行。

```json
"lines": [
  [
    {"key": "name", "component": "text", "label": "分支名"},
    {"key": "match", "component": "dropdown", "label": "组合", "options": ["all", "any"], "default": "all"}
  ],
  [
    {"key": "conds.0.field", "component": "text", "label": "字段"},
    {"key": "conds.0.op", "component": "dropdown", "label": "操作符", "options": ["=", "!="], "default": "="}
  ],
  [
    {"key": "conds.0.value", "component": "text", "label": "比较值"}
  ]
]
```

layout 里的 **repeat 行**把组接到参数上：

```json
{"key": "rules", "repeat": "branches"}
```

- 行模板里的每个单元格 = **数组元素的一个字段**（键路径，见 §8）。静态块
  （`h1`/`h2`/`divider`/`divider-weak`）不要写进行模板：它们会被序列化成元素上的
  一个空字段。静态块只放顶层 layout（自己的行）。
- `key` = **序列化目标参数名**，必须是配置参数；`repeat` = `groups` 里的组名。
- 每组**恰好被引用一次**：引用了未声明的组、同一组 repeat 两次、声明了却没被
  引用，都报错。repeat 行可带 `showIf`（引用顶层元素）。
- 整组就是数组：画布把行序列化成该参数的值——参数是数组类型时直接传数组；
  参数是字符串 JSON 类型时序列化成 JSON 文本（见 §8 案例①的桥接）。

## 6. 增删规则（整组就是数组）

- **行 key 编号只增不改**：行实例 key 形如 `<repeat key>[<n>]`（如 `rules[0]`），
  `n` 由画布维护的单调计数器分配；删除行不回收编号，既有行的编号永不改写
  （连线锚点稳定）。行序 = 数组序，按视觉顺序序列化。
- **行内 `＋<rowLabel>` = insert(index+1)**：在当前行后插入一条新行。
- **组尾 `＋`（文案 = `addLabel`）= push**：追加到末尾。
- **`addStart: true` 时组首另有 `＋` = unshift**：插到最前。
- **`✕删<rowLabel>`（`removable: true` 时出现）= splice**：删除该行，并**连带删除**
  挂在它元素上的所有连线（上游边一起消失，不悬空）。
- **条目 `＋<itemLabel>` / `✕删<itemLabel>`（分支组）**：行内编号条目的增删——
  条目是行内数组元素（如 `conds`），删中间一条时后面的编号前移（外接口名跟着挪）。

## 7. 抽象例子

一个演示「输入口 + showIf 行 + 可增删组（含组内 showIf）+ 输出口」的节点
（扫描器测试里的同一份，见 `center/internal/topology/nodeui_test.go`）：

```go
// Demo 演示：输入口 + showIf 行 + 可增删组 + 输出口。
// @ui {
//   "name": "Demo",
//   "description": "演示。",
//   "params": [
//     {"name":"data","type":"map[string]any","hasDefault":false,"defaultText":"","role":"in","help":"上游"},
//     {"name":"mode","type":"string","hasDefault":true,"defaultText":"快速","role":"config","help":"模式","enum":["快速","完整"]},
//     {"name":"limit","type":"int","hasDefault":true,"defaultText":"10","role":"config","help":"上限"},
//     {"name":"rows","type":"string","hasDefault":false,"defaultText":"","role":"config","help":"行序列（画布序列化写入）"}
//   ],
//   "layout": [
//     [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
//     [{"key":"mode","component":"dropdown","label":"模式","options":["快速","完整"],"default":"快速"}],
//     [{"key":"limit","component":"number","label":"上限","min":0,"max":100,"default":10,"showIf":{"key":"mode","equals":"完整"}}],
//     {"key":"rows","repeat":"branches"},
//     [{"key":"out","component":"output","label":"结果","type":"JSON"}]
//   ],
//   "groups": {
//     "branches": {
//       "row": [
//         {"key":"name","component":"text","label":"分支名"},
//         {"key":"op","component":"dropdown","label":"操作符","options":["=","!="],"default":"="},
//         {"key":"value","component":"port","label":"外接值","dir":"in","showIf":{"key":"op","in":["=","!="]}}
//       ],
//       "addLabel": "加一条规则",
//       "addStart": true,
//       "removable": true
//     }
//   }
// }
func Demo(data map[string]any, mode string, limit int, rows string) map[string]any { return nil }
```

读法：`limit` 只在模式 = 完整时出现；`rows` 是组的序列化目标（行序列 → 参数
值）；组的每行是 `{name, op, value}` 三个字段，`value` 是行内的外接输入口；
行可加（行内 `+`/组尾 `+`/组首 `+`）、可删（✕，连带删线）；出口 `out`。

## 8. 具体案例

### ① 条件节点的 `groups.branches`（桥接到现有 `rules`）

目标：把旧 `condition-rules` 区块换成组，**Go 节点零改动**——画布在调用前把
行序列化成节点现在认的 `rules` JSON 字符串。行模板走多行写法（§5）：**能同行的
同行**——分支名（`width=fill`）+ 组合（`width=96`）一行、字段（`width=fill`）+
操作符（`width=96`）一行，比较值整行宽独占一行（300px 卡宽下值完整可读）；
行标签、动作行与出口行仍是渲染器独占行（§5.1）；按钮文案走 `rowLabel`（分支）/
`itemLabel`（条件）：

```json
"layout": [
  [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
  {"key":"rules","repeat":"branches"},
  [{"key":"other","component":"output","label":"其他","type":"JSON"}]
],
"groups": {
  "branches": {
    "lines": [
      [
        {"key":"name","component":"text","label":"分支名","placeholder":"quietReached","width":"fill"},
        {"key":"match","component":"dropdown","label":"组合","options":["all","any"],"default":"all","width":96}
      ],
      [
        {"key":"conds.0.field","component":"text","label":"字段","placeholder":"LastActivityAgo","width":"fill"},
        {"key":"conds.0.op","component":"dropdown","label":"操作符","options":["=","!=",">",">=","<","<=","contains","notContains","empty","notEmpty"],"default":"=","width":96}
      ],
      [
        {"key":"conds.0.value","component":"text","label":"比较值","placeholder":"留空 = 取外接口"}
      ]
    ],
    "rowLabel": "分支",
    "itemLabel": "条件",
    "addLabel": "加一条规则",
    "removable": true
  }
}
```

卡片上的按钮因此各带文字、各指一处：`＋条件`（这条分支加一条条件）、
`✕删条件`（删这一条）、`＋分支`（在这条分支后插一条分支）、`✕删分支`（删这条
分支，连带删线）、组尾 `加一条规则`（末尾追加一条分支）。

桥接：行序列（每行 = 一条规则 `{name, match, conds:[{field,op,value}]}`）由画布
序列化成 `rules` 参数值（JSON 文本），`Condition(data, rules)` 一行不改。行的
`value` 留空时画布在该条目的「比较值」格显示外接输入口（既有行为，位置见 §3.2：
口与编号角标在该格的格内锚点上）；分支出口由画布按行渲染（`out:<name>`）+
固定 `other`——所以没有 `outs` 的节点，出口 key 自由。

### ② Session Sheet 的 `showIf`：`createValues` 只在开关打开时出现

`datatable.go#SessionSheet` 的 layout（本批已落地）：

```json
"layout": [
  [{"key":"data","component":"port","label":"上游数据","dir":"in"}],
  [{"key":"op","component":"dropdown","label":"操作","options":["read","write","delete"],"default":"read"}],
  [{"key":"matchFields","component":"text","label":"定位字段","placeholder":"sessionID;agent;host","default":"sessionID;agent;host"}],
  [{"key":"writeValues","component":"port","label":"写入值","dir":"in"}],
  [{"key":"writeFields","component":"text","label":"写入字段（旧画布）","placeholder":"分号分隔多列；留空 = 只读"}],
  [{"key":"newValues","component":"text","label":"写入值（旧画布）","placeholder":"与写入字段按位置成对"}],
  [{"key":"createIfMissing","component":"switch","label":"定位不到就新建","default":false}],
  [{"key":"createValues","component":"port","label":"新建补充","dir":"in","showIf":{"key":"createIfMissing","equals":"true"}}],
  [{"key":"out","component":"output","label":"结果","type":"JSON"}]
]
```

`createValues`（输入口）只在 `createIfMissing` 打开（值文本 = `"true"`）时渲染；
关掉开关只是不显示，已存值/已连的线不动，引擎照旧按名取值。另一个示范节点是
`delay.go#Delay`（`port` + `number` + `output` 三行）。

## 9. 禁止清单（硬规则）

1. **不许自造 component**：目录（§4）之外一律报错。
2. **不许自造 prop**：组件目录之外多写一个键就报错（写错拼写不会被静默忽略）。
   `align` / `width` 是所有组件共有的可选排列字段（§3.1），取值也严格校验：
   `align` 只许 `left|center|right`，`width` 只许 `auto|fill` 或正数（px）。
3. **layout 不许未声明**：repeat 引用未声明的组、控件 key 不在 `params`、输入口
   key 不是输入参数、出口 key 不在 `outs`（声明了 `outs` 时）——都报错。
4. **layout 不许重复/空行**：同一作用域 key 恰好出现一次；每组恰好被引用一次；
   行数组不许为空；**layout 完整**——每个参数恰好出现一次，声明出口每个出现一次。
5. **groups 声明了就必须被引用**；组字段只许 `row`/`lines`/`addLabel`/`addStart`/
   `removable`/`rowLabel`/`itemLabel`；`addLabel` 必填，`rowLabel`/`itemLabel` 写了
   就必须是非空字符串；行模板必须**恰好**用 `row`（单行）或 `lines`（多行）声明
   一个，每行非空。
6. **showIf 只许 key + 恰好一个 `equals`/`in`**，且只许引用同一作用域里的 key。
7. **渲染器无兜底**：layout 没声明的参数/出口就是不渲染；不存在「按类型猜
   控件」「按节点名特判」「旧 widgets/parts 字段回落」的第二条路径。唯一的
   例外是没有 layout 的极老快照（历史画布）：卡片按**参数声明顺序**平铺渲染
   （输入行 + 配置控件 + 出口锚点），不读任何旧字段。
8. **改 @ui 不改引擎**：值绑定只认 `params` 名；`layout`/`groups`/`showIf` 只
   影响渲染。

## 10. 校验与裁判

- 扫描器（`center/internal/topology`）按本规范全量校验：组件目录是 Go 侧唯一
  一份（`nodeui.go` 的 `uiComponentCatalog`），扫描与校验共用；错一条整个扫描
  失败，错误带 `文件#函数` 与原因，节点不上架。
- `scripts/check.sh` 的「Node UI schema」步骤直接跑扫描（
  `TestScanAllNodesValid`）：任何校验错误 → `exit 1`。这是唯一裁判。
- 整目录扫描输出被 golden 测试逐字节钉死（`ui_test.go`），新增/修改 layout 会
  显式更新 golden，防止漂移。
