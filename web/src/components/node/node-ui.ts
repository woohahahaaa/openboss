// NodeUI 适配层：节点界面是数据，函数是逻辑。
//
// 把「扫描定义（data.node）+ 画布实例数据」翻译成一套统一的渲染契约——
// title / description / role / inputs / configs / outputs / widget / parts 全部
// 从扫描定义推导（与 hapiy 项目「_UI 是数据、run 是函数」同一思路）。卡片
// 组件只按契约渲染，不再按节点名散落 if/else 分支。
//
// 这里不引入 JS 动态 import，也不改执行模型：扫描器照旧从 Go 源码注释产出
// 函数定义，NodeUI 只做展示层适配。
//
// 特殊区块（规则编辑器 / Session Sheet 字段区 / 提醒来源）与参数控件形态
// （@ui widgets）以扫描数据为准：@ui parts 声明区块（kind/title/接管参数），
// @ui widgets 声明控件形态；没有这两块的旧画布快照回落本文件的历史按名表
// 与类型推导。function-node.tsx 据 parts 挂对应控制器；区块接管的参数在这里
// 从通用输入/配置区剔除（hiddenInputs / hiddenConfigs）。
//
// 另外两处结构判定也集中在这里（都只读画布结构，不写数据）：
//   · isContainerNode / isTriggerContainer：容器与触发器容器识别；
//   · inTriggerScope：节点的祖先链里有没有触发器容器（红描边判定）。

import type { Node } from '@xyflow/react';
import type { FunctionNode, ParamInfo } from '@/lib/topologyTypes';
import { nodeParentId, paramValues, valueText } from '@/components/node/link-check';
import { parseUILayout, type UILayoutSpec } from '@/components/node/ui-spec';

/** 特殊区块种类：扫描 @ui parts 的允许集合 + 容器区块（容器没有扫描定义，
 *  由本适配层的 CONTAINER_PARTS 声明）。function-node.tsx 按 kind 挂控制器。 */
export const UI_PART_KINDS = [
    'condition-rules',
    'sheet-filter',
    'sheet-mode',
    'sheet-read-fields',
    'sheet-write',
    'sheet-create',
    'remind-source',
    'foreach-array-port',
    'loop-array-port',
    'loop-break-port',
    'loop-config',
] as const;

export type UIPartKind = (typeof UI_PART_KINDS)[number];

/** 参数控件形态（@ui widgets 的允许集合，与扫描器 uiWidgetKinds 同一份清单）。 */
export const UI_WIDGET_KINDS = ['enum', 'bool', 'union', 'json', 'digits', 'number', 'text'] as const;

export type UIWidgetKind = (typeof UI_WIDGET_KINDS)[number];

/** 一个特殊区块的声明（@ui parts 的一条）：kind 决定挂哪个控制器，title 是
 *  区块名，params 是区块接管的参数（不再出现在通用输入/配置区）。 */
export interface UIPartDecl {
    kind: UIPartKind;
    title: string;
    params: string[];
}

function isWidgetKind(v: string | undefined): v is UIWidgetKind {
    return !!v && (UI_WIDGET_KINDS as readonly string[]).includes(v);
}

function isPartKind(v: string | undefined): v is UIPartKind {
    return !!v && (UI_PART_KINDS as readonly string[]).includes(v);
}

/** 输出行：handle 是画布句柄 id（out / out:xxx），label/type 是显示名。 */
export interface NodeUIOutput {
    handle: string;
    label: string;
    type: string;
}

/** NodeUI：一份节点实例的完整渲染契约（全部从扫描定义 + 实例数据推导）。 */
export interface NodeUI {
    kind: 'function' | 'group' | 'foreach' | 'trigger' | 'port';
    /** 卡片标题（自定义名优先，回落默认名）。 */
    title: string;
    /** 无自定义名时的默认标题。 */
    defaultTitle: string;
    /** 扫描定义名（溯源）。 */
    name?: string;
    description?: string;
    filePath?: string;
    /** 扫描角色：trigger（触发器容器）/ generic（通用节点，可加自定义输入行）…… */
    role?: string;
    triggerKind?: 'timer' | 'event';
    /** Timer 触发器的周期参数名（扫描定义 periodParam，缺省 periodSeconds）。 */
    periodParam?: string;
    /** 卡片高亮配色（函数节点里的 Loop 等特殊卡；触发器/编组另有各自的卡片）。 */
    accent?: 'emerald';
    /** 可双击进入内部（容器类节点）。 */
    openable: boolean;
    /** 只读复合节点（编组锁定）。 */
    locked?: boolean;
    /** 输入口（含 parts 接管的，见 hiddenInputs）。 */
    inputs: ParamInfo[];
    /** 扫描定义里的全部配置参数（派生的「内部参数」面板只取其中 promote 的）。 */
    configs: ParamInfo[];
    /** 卡片通用配置区实际渲染的配置参数（parts 接管的已剔除）。 */
    inlineConfigs: ParamInfo[];
    /** 由 parts 接管、不在通用输入区渲染的输入口。 */
    hiddenInputs: string[];
    /** 输出行（条件/Session Sheet 的动态出口由卡片按 parts 单独渲染）。 */
    outputs: NodeUIOutput[];
    /** 输出区标题：输出 / 分流。 */
    outputSectionLabel: string;
    /** 特殊区块清单（partDecls 的 kind 列表；function-node.tsx 按它挂控制器）。 */
    parts: UIPartKind[];
    /** 特殊区块声明（@ui parts / 容器声明表：kind/title/接管参数）。 */
    partDecls: UIPartDecl[];
    /** @ui layout：卡片正文的行式渲染契约（行数组 + 组声明）。缺省 = 旧节点，
     *  卡片走既有渲染顺序；有 layout 时正文按它渲染（见 ui-layout.tsx）。 */
    layout?: UILayoutSpec;
    /** 通用节点（扫描定义 role=generic）：允许用户加一行自定义输入。 */
    generic: boolean;
    /** 用户追加的输入行（data.extraParams，随实例定义快照落盘）。 */
    extraParams: ParamInfo[];
}

// ---------------------------------------------------------------------------
// 名称 → 界面数据的表（原 function-node.tsx 里的按名分支收敛到这里）
// ---------------------------------------------------------------------------

/** 无 @out 声明节点的输出行显示名（handle 仍是整包 out，仅改显示文字）。 */
const OUTPUT_LABELS: Record<string, string> = {
    'Eye Event': '活动事件',
    EyeEvent: '活动事件',
    Timer: '触发',
    Constant: '常量值',
    Extract: '提取结果',
    'Boss Quiet': '动作执行结果',
    BossQuiet: '动作执行结果',
    'Boss Progress': '动作执行结果',
    BossProgress: '动作执行结果',
    Delay: '延迟放行',
    'Send Reminder': '动作执行结果',
    SendReminder: '动作执行结果',
    'Query Eye': '查询结果',
    QueryEye: '查询结果',
    'Child Check': '判断结果',
    ChildCheck: '判断结果',
    'Subsession Check': '判断结果',
    SubsessionCheck: '判断结果',
    'Clear Progress': '动作执行结果',
    ClearProgress: '动作执行结果',
    JSON: '字段值',
};

/** @out 出口的显示名覆盖（handle id 不变）：Foreach / 查询 EYE 的中文语义名。 */
const OUT_NAME_LABELS: Record<string, string> = {
    'Foreach:items': '逐项',
    'Foreach:all': '整个数组',
    'Query Eye:items': '逐条结果',
    'Query Eye:all': '整个结果数组',
    'QueryEye:items': '逐条结果',
    'QueryEye:all': '整个结果数组',
};

/** @out 出口的类型覆盖：逐项口投递的是元素包（JSON），整包口是数组本身。 */
const OUT_TYPE_LABELS: Record<string, string> = {
    'Foreach:items': 'JSON',
    'Foreach:all': '数组',
    'Query Eye:items': 'JSON',
    'Query Eye:all': '数组',
    'QueryEye:items': 'JSON',
    'QueryEye:all': '数组',
};

/** 输出区叫「输出」而不是「分流」的节点：不是决策分流。 */
const FLOW_OUTPUT_NODES = new Set(['Foreach', 'Query Eye', 'QueryEye', 'Trigger: Timer', 'Trigger: Eye Event']);

/** 卡片高亮配色（扫到即用；旧画布的 Subsession Check 与合并后的 ChildCheck 同敷衍名）。 */
const ACCENT_NODES: Record<string, 'emerald'> = {
    Loop: 'emerald',
    'Subsession Check': 'emerald',
};

/** 历史画布快照兜底：@ui parts 之前的按名区块表。新扫描数据一律自带 parts
 *  （扫描器校验），这里只服务没有 parts 的旧快照，保持迁移前的渲染。 */
const FALLBACK_NODE_PARTS: Record<string, UIPartDecl[]> = {
    Condition: [{ kind: 'condition-rules', title: '规则', params: ['rules'] }],
    'Session Sheet': [
        { kind: 'sheet-filter', title: '筛选字段', params: ['matchFields'] },
        { kind: 'sheet-mode', title: '操作模式', params: ['op'] },
        { kind: 'sheet-read-fields', title: '读取字段', params: [] },
        { kind: 'sheet-write', title: '写入值', params: ['writeValues', 'writeFields', 'newValues'] },
        { kind: 'sheet-create', title: '无记录则新建', params: ['createIfMissing', 'createValues'] },
    ],
    'Send Reminder': [{ kind: 'remind-source', title: '提醒来源', params: ['remindSource', 'remindText'] }],
    SendReminder: [{ kind: 'remind-source', title: '提醒来源', params: ['remindSource', 'remindText'] }],
};

/** 容器类节点的区块声明：容器没有扫描函数定义，契约在适配层声明——foreach
 *  的数组口 / 循环容器的数据口、跳出条件与循环配置（区块顺序 = 卡片渲染顺序）。 */
const CONTAINER_PARTS: { foreach: UIPartDecl[]; loop: UIPartDecl[] } = {
    foreach: [{ kind: 'foreach-array-port', title: '数组口', params: [] }],
    loop: [
        { kind: 'loop-array-port', title: '数据口', params: [] },
        { kind: 'loop-break-port', title: '跳出', params: [] },
        { kind: 'loop-config', title: '循环配置', params: ['maxLoops', 'breakCondition'] },
    ],
};

/** 卡片上不展示的历史配置参数（引擎仍读已存的配置值；旧画布兜底）。 */
const CARD_HIDDEN_CONFIGS: Record<string, string[]> = {
    Foreach: ['arrayField'],
};

/** 只许纯数字输入的历史参数兜底（新扫描数据由 @ui widgets 声明；周期秒带
 *  空格/字母会让「入口仲裁」与「实际触发」各说各话）。 */
const DIGITS_ONLY_PARAMS = new Set(['periodSeconds']);

/** 循环容器自身参数的声明替身：容器没有扫描函数定义，但这两个参数有固定的
 *  控件形态与默认值（与 loop.go 的 @config 注释、卡片控件一致）。 */
export const CONTAINER_PARAM_DECLS: Record<string, ParamInfo> = {
    maxLoops: { name: 'maxLoops', type: 'int', hasDefault: true, defaultText: '10', role: 'config' },
    breakCondition: { name: 'breakCondition', type: 'string', hasDefault: false, defaultText: '', role: 'config' },
};

/** isInputParamOf 参数走输入口：显式 role=in，或缺省 role 且无声明默认值。 */
export function isInputParamOf(p: ParamInfo): boolean {
    return p.role === 'in' || (p.role !== 'config' && !p.hasDefault);
}

/** isConfigParamOf 参数走配置区（与扫描器 @config / 缺省带默认值的判定同口径）。 */
export function isConfigParamOf(p: ParamInfo): boolean {
    return p.role === 'config' || (p.role !== 'in' && p.hasDefault);
}

/** widgetOf 参数在卡片上应使用的控件形态：@ui widgets 的声明优先（扫描数据
 *  驱动，缺省回落类型推导与历史按名兜底）——不按节点名分支。 */
export function widgetOf(param: ParamInfo): UIWidgetKind {
    if (isWidgetKind(param.widget)) return param.widget;
    if (param.enum && param.enum.length > 0) return 'enum';
    const t = param.type.toLowerCase();
    if (t.includes('bool')) return 'bool';
    const union = param.type
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean);
    if (union.length > 1) return 'union';
    if (t === 'json' || t.includes('map[') || t.includes('struct{')) return 'json';
    if (t.includes('int') || t.includes('float') || t.includes('number')) {
        return DIGITS_ONLY_PARAMS.has(param.name) ? 'digits' : 'number';
    }
    return 'text';
}

/** isPromotedParam 参数是否被 @ui promote 声明上浮（扫描器把命中参数的对象
 *  带上 "promote": true；ParamInfo 基础契约里没有这个可选字段，按扫描 JSON
 *  直读）。只有被声明的参数会出现在父级容器面板上。 */
function isPromotedParam(p: ParamInfo): boolean {
    return (p as ParamInfo & { promote?: boolean }).promote === true;
}

/** applyWidgets 把扫描定义的 widgets 覆盖贴到参数上：控件形态随参数走
 *  （ConfigControl 只拿得到 ParamInfo），无声明/非法值原样返回。 */
function applyWidgets(params: ParamInfo[], widgets: FunctionNode['widgets']): ParamInfo[] {
    if (!widgets) return params;
    return params.map((p) => {
        const w = widgets[p.name];
        return isWidgetKind(w) ? { ...p, widget: w } : p;
    });
}

/** partDeclsOf 区块声明：扫描数据（@ui parts）优先；没有 parts 的旧快照回落
 *  按名表（历史画布与迁移前渲染一致）。 */
function partDeclsOf(name: string | undefined, declared: FunctionNode['parts']): UIPartDecl[] {
    const fromData: UIPartDecl[] = [];
    for (const p of declared ?? []) {
        if (!p || !isPartKind(p.kind)) continue;
        fromData.push({
            kind: p.kind,
            title: p.title ?? '',
            params: (p.params ?? []).filter((x) => typeof x === 'string'),
        });
    }
    if (fromData.length > 0) return fromData;
    return (name && FALLBACK_NODE_PARTS[name]) || [];
}

/** typeLabelOf 输入/输出类型 → 中文显示（map[string]any=JSON / string=文本 / …）。 */
export function typeLabelOf(type: string | undefined): string {
    if (!type) return '';
    if (type === 'map[string]any') return 'JSON';
    if (type === 'string') return '文本';
    if (type === 'int') return '整数';
    if (type === 'any') return '数组/JSON';
    if (type === '[]any') return '数组';
    return type;
}

// ---------------------------------------------------------------------------
// 结构判定（只读画布结构）
// ---------------------------------------------------------------------------

type NodeLike = Pick<Node, 'type' | 'data'>;

/** 画布节点种类（组 / foreach / 触发器容器 都是容器）。
 *  注意：触发器容器在画布上的实际形态是 foreach 节点 + data.node.role=trigger
 *  （引擎与已迁移的默认画布都按这个形态；前端另兼容 type:"trigger" 这一
 *  画布类型写法）。渲染时两种形态都按触发器卡片渲染。 */
export function nodeKindOf(n: NodeLike): NodeUI['kind'] {
    if (n.type === 'trigger') return 'trigger';
    if (n.type === 'group-input' || n.type === 'group-output') return 'port';
    if (isContainerNode(n) && triggerKindOf(n)) return 'trigger';
    if (n.type === 'group') return 'group';
    if (n.type === 'foreach') return 'foreach';
    return 'function';
}

/** isContainerNode 内部可容纳成员、可双击进入的节点。 */
export function isContainerNode(n: NodeLike | undefined): boolean {
    if (!n) return false;
    return n.type === 'group' || n.type === 'foreach' || n.type === 'trigger';
}

/** triggerKindOf 容器是不是触发器容器（画布类型 trigger，或迁移期的
 *  foreach 容器携带触发器角色——按实际数据两处都认）。 */
export function triggerKindOf(n: NodeLike | undefined): string {
    if (!n || !isContainerNode(n)) return '';
    const d = (n.data ?? {}) as { triggerKind?: string; node?: { role?: string; triggerKind?: string } };
    if (n.type !== 'trigger' && d.node?.role !== 'trigger') return '';
    return (d.triggerKind ?? d.node?.triggerKind ?? '').trim();
}

/** isTriggerContainer 节点本身是不是触发器容器。 */
export function isTriggerContainer(n: Node | undefined): boolean {
    return triggerKindOf(n) !== '';
}

/** inTriggerScope 节点的祖先链里有没有触发器容器（自己不是触发器容器时看父链；
 *  触发器容器本身永远算「在触发器内」——它就是触发器）。 */
export function inTriggerScope(nodes: Node[], n: Node): boolean {
    if (isTriggerContainer(n)) return true;
    const byId = new Map(nodes.map((x) => [x.id, x]));
    const seen = new Set<string>();
    let pid = nodeParentId(n);
    while (pid && !seen.has(pid)) {
        seen.add(pid);
        const owner = byId.get(pid);
        if (!owner) return false;
        if (isTriggerContainer(owner)) return true;
        pid = nodeParentId(owner);
    }
    return false;
}

// ---------------------------------------------------------------------------
// 适配层本体
// ---------------------------------------------------------------------------

/** 读节点上用户追加的输入行（data.extraParams：通用节点的定义快照扩展）。 */
function extraParamsOf(n: NodeLike): ParamInfo[] {
    const raw = (n.data ?? {})['extraParams'];
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is ParamInfo => !!x && typeof x === 'object' && typeof (x as ParamInfo).name === 'string');
}

/** scanUIOf 从扫描定义推导渲染契约（无实例数据；添加菜单/新建节点用）。 */
export function scanUIOf(def: FunctionNode | undefined): NodeUI {
    const name = def?.name;
    // 参数控件形态：@ui widgets 覆盖优先（贴到参数上，见 widgetOf）。
    const params = applyWidgets(def?.params ?? [], def?.widgets);
    // 特殊区块：@ui parts 声明优先，旧快照回落按名表；区块接管的参数从通用
    // 输入/配置区剔除（由区块控制器渲染）。
    const partDecls = partDeclsOf(name, def?.parts);
    const parts = partDecls.map((p) => p.kind);
    const partParams = new Set(partDecls.flatMap((p) => p.params));
    const inputs = params.filter(isInputParamOf);
    const configs = params.filter(isConfigParamOf);
    const hiddenConfigs = [
        ...configs.filter((p) => partParams.has(p.name)).map((p) => p.name),
        ...(name ? (CARD_HIDDEN_CONFIGS[name] ?? []) : []),
    ].filter((x, i, arr) => arr.indexOf(x) === i);
    const inlineConfigs = configs.filter((p) => !hiddenConfigs.includes(p.name));
    const hiddenInputs = inputs.filter((p) => partParams.has(p.name)).map((p) => p.name);
    const outputs: NodeUIOutput[] = [];
    const outType = typeLabelOf(def?.returnType);
    if (def?.outs && def.outs.length > 0) {
        for (const o of def.outs) {
            outputs.push({
                handle: `out:${o.name}`,
                label: OUT_NAME_LABELS[`${name}:${o.name}`] ?? o.name,
                type: OUT_TYPE_LABELS[`${name}:${o.name}`] ?? outType,
            });
        }
    } else {
        outputs.push({ handle: 'out', label: OUTPUT_LABELS[name ?? ''] ?? 'result', type: outType });
    }
    return {
        kind: 'function',
        title: name ?? '',
        defaultTitle: name ?? '',
        name,
        description: def?.description,
        filePath: def?.filePath,
        role: def?.role,
        triggerKind: (def?.triggerKind as 'timer' | 'event' | undefined) || undefined,
        periodParam: def?.periodParam,
        accent: name ? ACCENT_NODES[name] : undefined,
        openable: false,
        inputs,
        configs,
        inlineConfigs,
        hiddenInputs,
        outputs,
        outputSectionLabel: name && FLOW_OUTPUT_NODES.has(name) ? '输出' : def?.outs && def.outs.length > 0 ? '分流' : '输出',
        parts,
        partDecls,
        layout: parseUILayout(def),
        generic: def?.role === 'generic',
        extraParams: [],
    };
}

/** containerUIOf 容器类节点的渲染契约（组 / foreach / 循环容器 / 触发器容器）。 */
function containerUIOf(n: NodeLike): NodeUI {
    const d = (n.data ?? {}) as Record<string, unknown>;
    const custom = typeof d.customTitle === 'string' ? d.customTitle.trim() : '';
    const kind = nodeKindOf(n);
    const loop = Boolean(d.loopKind);
    const node = d.node as FunctionNode | undefined;
    const triggerKind = triggerKindOf(n) as 'timer' | 'event' | '';
    const name = node?.name ?? (kind === 'trigger' ? (triggerKind === 'timer' ? 'Trigger: Timer' : 'Trigger: Eye Event') : undefined);
    // 容器区块声明（数据表）：foreach 数组口 / 循环容器数据口、跳出与循环配置。
    const partDecls = kind === 'foreach' ? (loop ? CONTAINER_PARTS.loop : CONTAINER_PARTS.foreach) : [];
    const partParams = new Set(partDecls.flatMap((p) => p.params));
    // 触发器容器的周期参数声明来自扫描定义（@ui widgets 一并生效）；循环容器
    // 的 maxLoops/breakCondition 来自容器参数声明表。
    const configs = kind === 'trigger'
        ? applyWidgets((node?.params ?? []).filter(isConfigParamOf), node?.widgets)
        : loop
          ? [CONTAINER_PARAM_DECLS.maxLoops, CONTAINER_PARAM_DECLS.breakCondition].filter((p) => partParams.has(p.name))
          : [];
    const defaultTitle =
        kind === 'group'
            ? (typeof d.title === 'string' && d.title) || 'Group'
            : kind === 'trigger'
              ? name ?? 'Trigger'
              : loop
                ? 'Loop'
                : 'Foreach';
    const outputs: NodeUIOutput[] = [];
    return {
        kind,
        title: custom || defaultTitle,
        defaultTitle,
        name,
        description: node?.description,
        filePath: node?.filePath,
        role: kind === 'trigger' ? 'trigger' : undefined,
        triggerKind: triggerKind || undefined,
        periodParam: node?.periodParam ?? (kind === 'trigger' ? 'periodSeconds' : undefined),
        openable: true,
        locked: kind === 'group' && !!d.locked,
        inputs: [],
        configs,
        inlineConfigs: configs,
        hiddenInputs: [],
        outputs,
        outputSectionLabel: '输出',
        parts: partDecls.map((p) => p.kind),
        partDecls,
        generic: false,
        extraParams: [],
    };
}

/** nodeUIOf 画布节点实例的渲染契约（函数节点的定义来自 data.node 快照）。 */
export function nodeUIOf(n: NodeLike): NodeUI {
    const kind = nodeKindOf(n);
    if (kind !== 'function') {
        const ui = containerUIOf(n);
        ui.extraParams = extraParamsOf(n);
        return ui;
    }
    const d = (n.data ?? {}) as { node?: FunctionNode; customTitle?: string };
    const ui = scanUIOf(d.node);
    const extra = extraParamsOf(n);
    ui.extraParams = extra;
    if (extra.length > 0) {
        // 用户追加的行并入契约：输入/配置按声明回流，输出不变。
        ui.inputs = [...ui.inputs, ...extra.filter(isInputParamOf)];
        ui.configs = [...ui.configs, ...extra.filter(isConfigParamOf)];
        ui.inlineConfigs = [...ui.inlineConfigs, ...extra.filter(isConfigParamOf)];
    }
    const custom = typeof d.customTitle === 'string' ? d.customTitle.trim() : '';
    ui.title = custom || ui.defaultTitle;
    return ui;
}

/** DerivedParamRow 容器面板上自动推导的一条「内部参数」：直接成员的配置参数
 *  （与成员自己的面板同源：扫描定义里的参数表）。改值直接写成员自身的配置。 */
export interface DerivedParamRow {
    /** 成员节点 id：改值写进这个节点的 data.values。 */
    memberId: string;
    /** 成员显示名（自定义名优先，回落节点名 / id）。 */
    memberLabel: string;
    /** 成员的扫描节点名（溯源提示用）。 */
    memberName?: string;
    /** 成员的配置参数声明（控件与成员卡片配置区同源）。 */
    param: ParamInfo;
    /** 当前值文本（undefined = 未编辑过，控件回落声明默认值）。 */
    value?: string;
}

/** derivedParamsOf 自动推导容器面板上的「内部参数」：遍历直接成员的渲染契约
 *  （与成员卡片配置区同源），只列出被 @ui promote 声明的配置参数——未声明的
 *  一个都不上浮，且只取直接成员（只上浮一层）。改值直写成员自身。 */
export function derivedParamsOf(nodes: Node[], container: Node): DerivedParamRow[] {
    const children = (container.data ?? {})['children'];
    if (!Array.isArray(children) || children.length === 0) return [];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const out: DerivedParamRow[] = [];
    for (const cid of children) {
        if (typeof cid !== 'string') continue;
        const member = byId.get(cid);
        if (!member || nodeKindOf(member) === 'port') continue;
        if ((member.data as { deprecated?: boolean }).deprecated) continue;
        const ui = nodeUIOf(member);
        const promoted = ui.configs.filter(isPromotedParam);
        if (promoted.length === 0) continue;
        const values = paramValues(member);
        for (const p of promoted) {
            const raw = values[p.name];
            out.push({
                memberId: member.id,
                memberLabel: ui.title,
                memberName: ui.name,
                param: p,
                value: raw === undefined ? undefined : valueText(raw),
            });
        }
    }
    return out;
}
