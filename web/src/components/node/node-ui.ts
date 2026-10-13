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
// 特殊区块（规则编辑器 / Session Sheet 字段区 / 提醒来源）以 parts 声明，
// function-node.tsx 据此挂上对应控制器；这些区块接管的参数在这里声明为
// hiddenConfigs / hiddenInputs（不再出现在通用输入/配置区）。
//
// 另外两处结构判定也集中在这里（都只读画布结构，不写数据）：
//   · isContainerNode / isTriggerContainer：容器与触发器容器识别；
//   · inTriggerScope：节点的祖先链里有没有触发器容器（红描边判定）。

import type { Node } from '@xyflow/react';
import type { FunctionNode, ParamInfo } from '@/lib/topologyTypes';
import { isExposeLink, nodeParentId, paramValues, valueText, type ExposeLink } from '@/components/node/link-check';

/** 节点卡片上的特殊区块：由 function-node.tsx 挂对应控制器渲染。 */
export type UIPartKind =
    | 'condition-rules'
    | 'sheet-filter'
    | 'sheet-mode'
    | 'sheet-read-fields'
    | 'sheet-write'
    | 'sheet-create'
    | 'remind-source';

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
    /** 扫描定义里的全部配置参数（派生的「内部参数」面板用它）。 */
    configs: ParamInfo[];
    /** 卡片通用配置区实际渲染的配置参数（parts 接管的已剔除）。 */
    inlineConfigs: ParamInfo[];
    /** 由 parts 接管、不在通用输入区渲染的输入口。 */
    hiddenInputs: string[];
    /** 输出行（条件/Session Sheet 的动态出口由卡片按 parts 单独渲染）。 */
    outputs: NodeUIOutput[];
    /** 输出区标题：输出 / 分流。 */
    outputSectionLabel: string;
    /** 特殊区块清单。 */
    parts: UIPartKind[];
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

/** 特殊区块声明（键 = 扫描定义名）。 */
const NODE_PARTS: Record<string, UIPartKind[]> = {
    Condition: ['condition-rules'],
    'Session Sheet': ['sheet-filter', 'sheet-mode', 'sheet-read-fields', 'sheet-write', 'sheet-create'],
    'Send Reminder': ['remind-source'],
    SendReminder: ['remind-source'],
};

/** parts 接管的配置参数（不在卡片通用配置区渲染，由区块控制器渲染）。 */
const PART_CONFIG_HIDE: Record<string, string[]> = {
    Condition: ['rules'],
    'Send Reminder': ['remindSource', 'remindText'],
    SendReminder: ['remindSource', 'remindText'],
};

/** parts 接管的输入口（Sheet 的写入值/新建补充在写入区单独渲染）。 */
const PART_INPUT_HIDE: Record<string, string[]> = {
    'Session Sheet': ['createValues', 'writeValues'],
};

/** 卡片上不展示的历史配置参数（引擎仍读已存的配置值）。 */
const CARD_HIDDEN_CONFIGS: Record<string, string[]> = {
    Foreach: ['arrayField'],
};

/** 只许纯数字输入的参数：周期秒带空格/字母会让「入口仲裁」与「实际触发」各说各话。 */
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

/** widgetOf 参数在卡片上应使用的控件形态（从参数声明推导，不按节点名分支）。 */
export function widgetOf(param: ParamInfo): 'enum' | 'bool' | 'union' | 'json' | 'digits' | 'number' | 'text' {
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
    const params = def?.params ?? [];
    const parts = name ? (NODE_PARTS[name] ?? []) : [];
    const configs = params.filter(isConfigParamOf);
    const hiddenConfigs = [
        ...(name ? (PART_CONFIG_HIDE[name] ?? []) : []),
        ...(name ? (CARD_HIDDEN_CONFIGS[name] ?? []) : []),
    ].filter((x, i, arr) => arr.indexOf(x) === i);
    // Session Sheet：配置全部由 parts 区块接管（卡片不出通用配置区）。
    const inlineConfigs = parts.some((p) => p.startsWith('sheet-'))
        ? []
        : configs.filter((p) => !hiddenConfigs.includes(p.name));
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
        inputs: params.filter(isInputParamOf),
        configs,
        inlineConfigs,
        hiddenInputs: name ? (PART_INPUT_HIDE[name] ?? []) : [],
        outputs,
        outputSectionLabel: name && FLOW_OUTPUT_NODES.has(name) ? '输出' : def?.outs && def.outs.length > 0 ? '分流' : '输出',
        parts,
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
    const configs = kind === 'trigger'
        ? (node?.params ?? []).filter(isConfigParamOf)
        : loop
          ? [CONTAINER_PARAM_DECLS.maxLoops, CONTAINER_PARAM_DECLS.breakCondition]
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
        parts: [],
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
    /** 旧画布残留：值是 {"$expose":…} 链接对象（前端已不解析提升机制，
     *  只读展示「由父级提供」；画布迁移阶段会把值内联后自然消失）。 */
    linked?: boolean;
}

/** derivedParamsOf 自动推导容器面板上的「内部参数」：遍历直接成员的渲染契约
 *  （与成员卡片配置区同源），列出每个成员的配置参数。改值直写成员自身。 */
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
        if (ui.configs.length === 0) continue;
        const values = paramValues(member) as Record<string, string | ExposeLink | undefined>;
        for (const p of ui.configs) {
            const raw = values[p.name];
            out.push({
                memberId: member.id,
                memberLabel: ui.title,
                memberName: ui.name,
                param: p,
                value: raw === undefined || isExposeLink(raw) ? undefined : valueText(raw),
                linked: isExposeLink(raw),
            });
        }
    }
    return out;
}
