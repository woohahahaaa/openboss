// 自定义节点：一个被扫描出来的 function 渲染成的逻辑拓扑节点。
// 结构同 hapiy 的 node 组件：Handle（连线锚点）由 @xyflow/react 提供，
// edge 端点由框架计算 —— 告别手写 SVG 几何，拖动/缩放实时跟随。

import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import type { Node } from '@xyflow/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import type { FunctionNode, ParamInfo } from '@/lib/topologyTypes';
import { fetchConfig } from '@/lib/api';
import { X, Bug, Link2, Unlink, CornerUpLeft } from 'lucide-react';
import { valueText, type ExposedRef, type ParamValue } from '@/components/node/link-check';
import { paramDisplayLabel } from '@/components/node/param-labels';
import { useSpotlightKeys } from '@/components/node/search-spotlight';
import {
    CondRuleDialog,
    condHandle,
    condIndexLabel,
    condOpLabel,
    condUsesExternal,
    parseCondRules,
    serializeCondRules,
    type CondRule,
} from '@/components/node/route-editor';

/** RF 节点数据：承载扫描节点本体 + 配置值 + 操作回调。 */
export interface FunctionNodeData {
    node: FunctionNode;
    /** 配置值：字面量字符串，或指向父容器暴露参数的链接对象（{"$expose":"e1"}）。 */
    values: Record<string, ParamValue>;
    routeHandles?: string[];
    onConfigChange: (param: string, value: string) => void;
    onRemove: () => void;
    /** Session Sheet 专用：读取 / 写入 / 删除 显式模式（由「操作」配置驱动，引擎与卡片共用）。 */
    sheetMode?: 'read' | 'write' | 'delete';
    onSetSheetMode?: (mode: 'read' | 'write' | 'delete') => void;
    /** 用户自定义显示名（双击标题改名；只改显示，node.name 不动）。 */
    customTitle?: string;
    onRename?: (title: string) => void;
    /** 被提升到父容器的参数：参数名 → 父级暴露项（只读渲染 + 悬浮提示）。 */
    exposed?: Record<string, ExposedRef>;
    /** 该节点是否在编组/容器里（决定「暴露到父级」是否可用）。 */
    hasParent?: boolean;
    /** 右键菜单动作：暴露 / 取消暴露 / 跳到父级面板。 */
    onExposeParam?: (param: string) => void;
    onUnexposeParam?: (param: string) => void;
    onFocusParent?: () => void;
}

// data 需要 RF 的 Record<string, unknown> 约束（v12 节点数据类型约束）。
export type FunctionFlowNode = Node<FunctionNodeData & Record<string, unknown>, 'function'>;

/** 设置页两份全局提醒文案（监工/进度）：发送提醒节点的预览数据源。 */
type RemindTemplates = { monitor: string; progress: string };

let remindTemplatesCache: RemindTemplates | null = null;
let remindTemplatesPromise: Promise<RemindTemplates | null> | null = null;

// loadRemindTemplates 拉取 /api/config 里的两份全局提醒文案；多实例共享同
// 一请求，失败不缓存（下次挂载重试）。
function loadRemindTemplates(): Promise<RemindTemplates | null> {
    if (!remindTemplatesPromise) {
        remindTemplatesPromise = fetchConfig().then((snap) => {
            remindTemplatesCache = snap ? { monitor: snap.reminderText, progress: snap.progressReportText } : null;
            return remindTemplatesCache;
        });
    }
    return remindTemplatesPromise;
}

/** 端口 handle：贴卡片左/右边框。放在「相对定位」的参数行/输出行内部，
 *  用 top:50% + translate 居中于该行 —— 位置始终和对应文字行对齐，
 *  不再依赖手算的数字偏移。 */
const handleCls =
    '!size-3 !rounded-full !border-2 !border-primary !bg-card transition-transform hover:!scale-125 hover:!bg-primary nodrag';

/** 无 @out 声明节点的输出行显示名：中文、按节点语义命名。handle 仍是整包
 *  `out` 口，仅改显示文字，不影响引擎路由（引擎按整包转发）。 */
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

/** @out 出口的显示名覆盖（handle id 不变，仅改显示文字）：Foreach 的两个
 * 出口给中文语义名——items 出去的是逐元素包（map），all 出去的是整个数组。 */
const OUT_NAME_LABELS: Record<string, string> = {
    'Foreach:items': '逐项',
    'Foreach:all': '整个数组',
    'Query Eye:items': '逐条结果',
    'Query Eye:all': '整个结果数组',
    'QueryEye:items': '逐条结果',
    'QueryEye:all': '整个结果数组',
};

/** @out 出口的类型覆盖（默认走 typeLabelOf(returnType)）：逐项口投递的是
 * 元素包（JSON），整包口投递的是数组本身。 */
const OUT_TYPE_LABELS: Record<string, string> = {
    'Foreach:items': 'JSON',
    'Foreach:all': '数组',
    'Query Eye:items': 'JSON',
    'Query Eye:all': '数组',
    'QueryEye:items': 'JSON',
    'QueryEye:all': '数组',
};

/** 输入类型 → 中文显示（map[string]any=JSON / string=文本 / int=整数，其余原样）。
 * any = 数组直传节点的输入（数组或整包二选一）；[]any = 数组输出。 */
function typeLabelOf(type: string | undefined): string {
    if (!type) return '';
    if (type === 'map[string]any') return 'JSON';
    if (type === 'string') return '文本';
    if (type === 'int') return '整数';
    if (type === 'any') return '数组/JSON';
    if (type === '[]any') return '数组';
    return type;
}

/** 卡片标题的虫子 icon 由后端扫描器驱动：node.reportsDebug = 源文件里有
 *  debug console 上报调用（AST 检测），无人工名单。 */

function PortHandle({ type, id }: { type: 'target' | 'source'; id: string }) {
    const isIn = type === 'target';
    return (
        <Handle
            type={type}
            position={isIn ? Position.Left : Position.Right}
            id={id}
            className={handleCls}
            style={{
                left: isIn ? -7 : undefined,
                right: isIn ? undefined : -7,
                top: '50%',
                transform: 'translateY(-50%)',
            }}
        />
    );
}

/** 参数行：一行内名字 + 类型 + 端口标题，输入 handle 嵌在行内（与文字同行）。
 *  右键出「暴露到父级 / 取消暴露 / 跳转到父级」菜单；被提升的参数行显示
 *  绿色只读链接块（值由父级编组面板提供）。 */
function PortRow({
    param,
    nodeName,
    exposed,
    onContextMenu,
}: {
    param: ParamInfo;
    nodeName?: string;
    exposed?: ExposedRef;
    onContextMenu?: (e: React.MouseEvent) => void;
}) {
    const typeLabel = typeLabelOf(param.type);
    const label = paramDisplayLabel(nodeName, param.name);
    return (
        <div
            className={cn(
                'relative flex h-5 items-center gap-2 px-3 text-[11px]',
                exposed && 'bg-emerald-500/10',
            )}
            onContextMenu={onContextMenu}
        >
            <PortHandle type="target" id={`in:${param.name}`} />
            <span className="min-w-0 shrink truncate font-mono" title={param.help || param.name}>
                {label}
            </span>
            {exposed ? (
                <PromotedChip exposed={exposed} fallback={param.defaultText} />
            ) : (
                typeLabel && <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{typeLabel}</span>
            )}
        </div>
    );
}

/** ownerLabelOf 只读块的父级名（悬空时显示溯源节点 id）。 */
function ownerLabelOf(exposed: ExposedRef): string {
    if (exposed.owner) {
        const d = exposed.owner.data as { customTitle?: string; title?: string };
        return d.customTitle?.trim() || d.title?.trim() || exposed.owner.id;
    }
    return exposed.entry.src?.node ?? exposed.entry.id;
}

/** 被提升参数的只读链接块：绿色底（悬空 = 琥珀底）+ 链接图标 + 值。
 *  值由父级编组面板提供，这里只读；悬空时显示回落的声明默认值。 */
export function PromotedChip({ exposed, fallback }: { exposed: ExposedRef; fallback?: string }) {
    const dangling = !!exposed.dangling;
    const raw = dangling ? (fallback ?? '') : (exposed.entry.value ?? '');
    const title = dangling
        ? `父级面板上已没有这个暴露参数（${exposed.entry.id}）：执行时回落到参数默认值`
        : `由父级「${ownerLabelOf(exposed)}」提供：${exposed.entry.label ?? exposed.entry.id}（只读）`;
    return (
        <span
            className={cn(
                'relative ml-auto flex min-w-0 shrink items-center gap-1 rounded px-1 py-px',
                dangling ? 'bg-amber-500/15 text-amber-600' : 'bg-emerald-500/15 text-emerald-700',
            )}
            title={title}
        >
            {dangling ? <Unlink className="size-3 shrink-0" /> : <Link2 className="size-3 shrink-0" />}
            <span className="min-w-0 truncate font-mono text-[10px]">
                {raw.trim() !== '' ? raw : '(由父级提供)'}
            </span>
        </span>
    );
}

/** 参数行右键菜单：暴露到父级 / 取消暴露 / 跳转到父级。手写弹层（与添加节点
 *  菜单同一套样式与交互）：fixed 定位 + 全屏透明遮罩点击关闭。函数节点的
 *  参数行与循环容器的自身参数（maxLoops / breakCondition）共用。 */
export function ParamMenu({
    at,
    title,
    exposed,
    canExpose,
    onClose,
    onExpose,
    onUnexpose,
    onFocusParent,
}: {
    at: { x: number; y: number };
    title: string;
    exposed?: ExposedRef;
    canExpose: boolean;
    onClose: () => void;
    onExpose: () => void;
    onUnexpose: () => void;
    onFocusParent: () => void;
}) {
    const itemCls =
        'flex min-h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-xs transition-colors hover:bg-muted';
    return (
        <>
            <div
                className="fixed inset-0 z-40 bg-transparent"
                onMouseDown={(e) => {
                    if (e.button === 0) onClose();
                }}
                onContextMenu={(e) => {
                    e.preventDefault();
                    onClose();
                }}
                aria-hidden="true"
            />
            <div
                className="fixed z-50 flex w-52 flex-col overflow-hidden rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-lg"
                style={{ left: at.x, top: at.y }}
                role="menu"
            >
                <div className="truncate border-b border-border px-2 py-1 text-[10px] text-muted-foreground" title={title}>
                    {title}
                </div>
                {exposed ? (
                    <>
                        <button type="button" className={itemCls} onClick={onUnexpose}>
                            <Unlink className="size-3.5 shrink-0" />
                            取消暴露（收回当前值）
                        </button>
                        <button type="button" className={itemCls} onClick={onFocusParent}>
                            <CornerUpLeft className="size-3.5 shrink-0" />
                            跳转到父级
                        </button>
                    </>
                ) : (
                    <button
                        type="button"
                        className={cn(itemCls, !canExpose && 'cursor-not-allowed opacity-50 hover:bg-transparent')}
                        disabled={!canExpose}
                        title={canExpose ? '把本参数提升到父级编组面板，内部显示为只读引用' : '该节点不在编组/容器里：先把它放进编组才能暴露'}
                        onClick={onExpose}
                    >
                        <Link2 className="size-3.5 shrink-0" />
                        暴露到父级
                    </button>
                )}
            </div>
        </>
    );
}

/** 配置控件本体：bool → 开关行，数字 → 数字输入，联合类型 → 下拉，json → 文本域，
 *  其余 → 文本。编组面板的「暴露参数」区块复用同一套控件（见 group.tsx）。 */
export function ConfigControl({
    param,
    value,
    onChange,
}: {
    param: ParamInfo;
    value: string | undefined;
    onChange: (v: string) => void;
}) {
    const t = param.type.toLowerCase();
    // 未编辑过时，配置控件用注释/默认值作为初始值（开关开合、输入框初始内容）。
    const v = value ?? (param.hasDefault ? param.defaultText : '');
    // 后端 @options 声明的枚举 → 下拉框（如 操作符 / 动作类型 / 写入字段）。
    if (param.enum && param.enum.length > 0) {
        return (
            <select
                value={v}
                onChange={(e) => onChange(e.target.value)}
                className="h-6 w-full rounded border border-input bg-transparent px-1 text-[11px] outline-none nodrag"
            >
                {param.enum.map((opt) => (
                    <option key={opt} value={opt}>
                        {opt}
                    </option>
                ))}
            </select>
        );
    }
    if (t.includes('bool')) {
        return (
            <button
                type="button"
                role="switch"
                aria-checked={v === 'true'}
                onClick={() => onChange(String(v !== 'true'))}
                className="flex h-7 w-full items-center justify-between rounded-md border border-input px-2 text-xs transition-colors hover:bg-muted/50 nodrag"
            >
                <span className="text-muted-foreground">{v === 'true' ? 'true' : 'false'}</span>
                <span
                    className={cn(
                        'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors',
                        v === 'true' ? 'bg-primary' : 'bg-input',
                    )}
                >
                    <span
                        className={cn(
                            'inline-block size-3 rounded-full bg-background shadow transition-transform',
                            v === 'true' ? 'translate-x-3.5' : 'translate-x-0.5',
                        )}
                    />
                </span>
            </button>
        );
    }
    const union = param.type
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean);
    if (union.length > 1) {
        return (
            <select
                value={v}
                onChange={(e) => onChange(e.target.value)}
                className="h-7 w-full rounded-md border border-input bg-transparent px-2 text-xs outline-none nodrag"
            >
                {union.map((opt) => (
                    <option key={opt} value={opt}>
                        {opt.replace(/^['"]|['"]$/g, '')}
                    </option>
                ))}
            </select>
        );
    }
    if (t === 'json' || t.includes('map[') || t.includes('struct{')) {
        return (
            <textarea
                rows={3}
                value={v}
                placeholder={param.defaultText || '{"字段":"值"}'}
                onChange={(e) => onChange(e.target.value)}
                className="block w-full resize-y rounded-md border border-input bg-transparent px-2 py-1 font-mono text-[10px] leading-snug outline-none nodrag nowheel"
            />
        );
    }
    if (t.includes('int') || t.includes('float') || t.includes('number')) {
        // Timer 的周期秒只许纯数字：带空格/字母的值会让「入口仲裁」与「实际
        // 触发」各说各话（后端已兼容 TrimSpace，前端直接从输入挡掉）。
        const digitsOnly = param.name === 'periodSeconds';
        return (
            <Input
                className="h-6 text-[11px] nodrag"
                type={digitsOnly ? 'text' : 'number'}
                inputMode={digitsOnly ? 'numeric' : undefined}
                placeholder={param.defaultText}
                value={v}
                onChange={(e) => onChange(digitsOnly ? e.target.value.replace(/\D+/g, '') : e.target.value)}
            />
        );
    }
    return (
        <Input
            className="h-6 text-[11px] nodrag"
            type="text"
            placeholder={param.defaultText || '填入值'}
            value={v}
            onChange={(e) => onChange(e.target.value)}
        />
    );
}

export function FunctionNode({ id, data, selected }: NodeProps<FunctionFlowNode>) {
    const node = data.node;
    // 画布配置值：被提升的参数存的是链接对象（只读渲染里单独显示），这里统一
    // 取字面量文本——其余读数点（规则/字段清单/模式判断）语义不变。
    const values = data.values ?? {};
    const vtext = (param: string) => valueText(values[param]);
    // 被提升到父级的参数（只读 + 绿色链接块）。
    const exposed = data.exposed ?? {};
    // 参数行右键菜单（暴露到父级 / 取消暴露 / 跳转到父级）。
    const [paramMenu, setParamMenu] = useState<{ param: string; x: number; y: number } | null>(null);
    const openParamMenu = (param: string) => (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setParamMenu({ param, x: e.clientX, y: e.clientY });
    };
    const paramLabelOf = (param: string) => paramDisplayLabel(node.name, param);
    // 搜索跳转的「命中字段」高亮（context 下发，不入 data，避免被持久化）。
    const spotlightKeys = useSpotlightKeys(id);
    const shot = (key: string) => Boolean(spotlightKeys?.includes(key));
    const shotValue = (key: string) => shot(`value:${key}`);
    const shotTitle = shot('name') || shot('title') || shot('customTitle');
    // 废弃节点（对应函数已删除）：data.deprecated 由画布按最新扫描结果维护。
    const deprecated = Boolean((data as { deprecated?: boolean }).deprecated);
    // 与 foreach / 编组同色的节点：Loop（循环）与 Subsession Check（找子会话）。
    const accentNode = node.name === 'Loop' || node.name === 'Subsession Check';
    // 参数显示名：先看节点级覆盖，再走通用表。
    const labelOf = (name: string) => paramDisplayLabel(node.name, name);
    const isSheetNode = node.name === 'Session Sheet';
    // Session Sheet 的「无记录则新建」开关：关着时不出「新建字段」输入口。
    const sheetCreateOn = vtext('createIfMissing') === 'true';
    // 旧版逐字段写入配置（writeFields/newValues）：新模型下只读展示；引擎在
    // 未连「写入值」口时仍按它执行。
    const legacyWriteFields = vtext('writeFields').trim();
    const legacyWrite = legacyWriteFields
        ? `${legacyWriteFields} = ${vtext('newValues').trim()}`
        : '';
    const isInput = (p: ParamInfo): boolean =>
        p.role === 'in' || (p.role !== 'config' && !p.hasDefault);
    const isConfig = (p: ParamInfo): boolean =>
        p.role === 'config' || (p.role !== 'in' && p.hasDefault);
    const inputs = (node.params ?? []).filter(
        (p) =>
            isInput(p) &&
            // 写入值 / 新建补充两口在卡片对应区域单独渲染（写入区 / 新建开关下方），
            // 不挤在顶部「输入」区。
            !(isSheetNode && (p.name === 'createValues' || p.name === 'writeValues')),
    );
    const configs = (node.params ?? []).filter(isConfig);
    // 条件判断：规则区自己渲染（规则方块 = 规则名 + 条件行 + 出口），配置区
    // 不再出现「规则」这一行。
    const isCond = node.name === 'Condition';
    // 发送提醒：提醒来源三态切换（监工提示语 / 进度汇报提示语 / 手动输入），
    // 配置区不再出现「提醒来源」「提醒文案」两行（各自由专属控件渲染）。
    const isRemind = node.name === 'Send Reminder' || node.name === 'SendReminder';    const isForeachFn = node.name === 'Foreach';
    const visibleConfigs = isCond
        ? configs.filter((p) => p.name !== 'rules')
        : isRemind
          ? configs.filter((p) => p.name !== 'remindSource' && p.name !== 'remindText')
          : isForeachFn
            // Foreach 数组直传：数组字段只对旧画布的整包输入有意义，卡片上
            // 不再显示（引擎仍读已存的配置值）。
            ? configs.filter((p) => p.name !== 'arrayField')
            : configs;
    const condRules = useMemo(() => (isCond ? parseCondRules(valueText(data.values?.['rules'])) : []), [isCond, data.values]);
    const [editingRule, setEditingRule] = useState<number | null>(null);
    const [editingTitle, setEditingTitle] = useState(false);
    // 改名用本地草稿：输入过程中不触发外部状态更新（避免每键重渲染打断
    // 中文输入法组合输入）；失焦/回车才提交，Esc 取消。
    const [draftTitle, setDraftTitle] = useState('');
    const cancelTitleRef = useRef(false);
    /** 单条规则改完写回整串规则（出口名 / 外接口跟着刷新）。 */
    const saveCondRule = (i: number, r: CondRule) => {
        data.onConfigChange('rules', serializeCondRules(condRules.map((x, j) => (j === i ? r : x))));
    };
    const addCondRule = () => {
        const used = new Set(condRules.map((r) => r.name));
        let n = condRules.length + 1;
        while (used.has(`规则 ${n}`)) n += 1;
        data.onConfigChange('rules', serializeCondRules([...condRules, { name: `rule${n}`, match: 'all', conds: [] }]));
    };
    // Session Sheet：显式 读取/写入/删除 模式。旧数据无「操作」键时按
    // 「写入字段是否为空」推断（删除模式必须显式选中）。
    const isSheet = isSheetNode;
    const sheetOp = vtext('op').trim();
    const sheetMode: 'read' | 'write' | 'delete' | null =
        isSheet
            ? (data.sheetMode ??
                (sheetOp === 'delete'
                    ? 'delete'
                    : sheetOp === 'write'
                      ? 'write'
                      : sheetOp === 'read'
                        ? 'read'
                        : vtext('readFields').trim()
                          ? 'read'
                          : vtext('writeFields').trim()
                            ? 'write'
                            : 'read'))
            : null;
    // 读取的输出模式：命中第一条（逐列读值，旧行为）/ 命中所有（筛出一批，数组输出）。
    const sheetReadAll = vtext('outputMode').trim() === 'all' || sheetOp === 'all';
    // 发送提醒：来源三态，按钮用与设置页一致的全名。旧存档无「提醒来源」键
    // → 手动输入（引擎同规则，空值沿用手填的提醒文案）。模块值与设置页文案
    // 同名，引擎按名渲染模板。
    const remindSources = ['supervisor', 'progress', 'manual'] as const;
    const REMIND_LABELS: Record<string, string> = {
        supervisor: '监工提示语',
        progress: '进度汇报提示语',
        manual: '手动输入',
    };
    const remindMode = remindSources.find((s) => s === vtext('remindSource').trim()) ?? 'manual';
    const remindTextDefault = configs.find((p) => p.name === 'remindText')?.defaultText ?? '';
    // 预览用的两份全局提醒文案（与设置页同源）：多实例共享一次请求。
    const [remindTemplates, setRemindTemplates] = useState(remindTemplatesCache);
    useEffect(() => {
        if (!isRemind) return;
        let alive = true;
        void loadRemindTemplates().then((t) => {
            if (alive) setRemindTemplates(t);
        });
        return () => {
            alive = false;
        };
    }, [isRemind]);
    // 逐字段编辑：读模式用「读取字段」（分号），写模式用「写入字段+新值」（分号按位对应）。
    const parseFieldList = (raw: string | undefined): string[] =>
        (raw ?? '').split(';').map((s) => s.trim()).filter(Boolean);
    const sheetRows = useMemo(() => {
        if (!isSheet) return [];
        // 读模式：字段行源为「读取字段」；写模式：字段行源为「写入字段」。
        // 切换模式只改 UI 展示与读写目标键，字段行原样保留。
        if (sheetMode === 'read') {
            const fields = parseFieldList(valueText(data.values?.['readFields']));
            return fields.map((field) => ({ field, value: '' }));
        }
        const fields = parseFieldList(valueText(data.values?.['writeFields']));
        const vals = valueText(data.values?.['newValues']).split(';').map((s) => s.trim());
        return fields.map((field, i) => ({ field, value: vals[i] ?? '' }));
    }, [isSheet, sheetMode, data.values]);
    // 字段名候选：来自后端 @options 声明的可写字段（写入字段 param 的 enum）。
    const sheetFieldOptions =
        configs.find((p) => p.name === 'writeFields')?.enum ?? [];
    // 行编辑（读模式回写 读取字段）：写入值改走「写入值」JSON 口，不再有逐行
    // 写值编辑。
    const persistSheetRows = (rows: Array<{ field: string; value: string }>) => {
        data.onConfigChange('readFields', rows.map((r) => r.field).join(';'));
    };
    const updateSheetRow = (i: number, patch: { field?: string; value?: string }) => {
        const next = sheetRows.map((r, j) => (j === i ? { ...r, ...patch } : r));
        persistSheetRows(next);
    };
    const addSheetRow = () => {
        // 新增行预选第一个可用字段，避免空字段行被 parseFieldList 过滤后"点了没反应"。
        const def = sheetFieldOptions[0] ?? 'State';
        persistSheetRows([...sheetRows, { field: def, value: '' }]);
    };
    const removeSheetRow = (i: number) => {
        persistSheetRows(sheetRows.filter((_, j) => j !== i));
    };
    // 筛选字段：可编辑的定位键列表（默认 sessionID;agent;host），值从上游
    // 数据包按键取；删到空行 = 该键不参与筛选（通配）。命中多条取第一条。
    // 键名按数据包实际键（agent/host）；旧存档里的 agentID/hostID 拼法在
    // 展示和回写时都归一化为 agent/host。
    const FILTER_KEYS = ['sessionID', 'agent', 'host'];
    // 筛选字段行候选：定位三键 + 全表字段（State 等）；值都取自数据包。
    const filterKeyOptions = [...FILTER_KEYS, ...sheetFieldOptions.filter((k) => !FILTER_KEYS.includes(k))];
    const normalizeFilterKey = (k: string) => (k === 'agentID' ? 'agent' : k === 'hostID' ? 'host' : k);
    const filterRows = useMemo(() => {
        if (!isSheet) return [];
        return parseFieldList(valueText(data.values?.['matchFields'])).map((key) => ({ key: normalizeFilterKey(key) }));
    }, [isSheet, data.values]);
    const persistFilterRows = (rows: Array<{ key: string }>) => {
        data.onConfigChange('matchFields', rows.map((r) => normalizeFilterKey(r.key)).join(';'));
    };
    const addFilterRow = () => {
        // 新增行预选最靠近的定位键，保证行数只增不减必有键可选。
        const used = new Set(filterRows.map((r) => r.key));
        const def = FILTER_KEYS.find((k) => !used.has(k)) ?? 'sessionID';
        persistFilterRows([...filterRows, { key: def }]);
    };
    const removeFilterRow = (i: number) => {
        persistFilterRows(filterRows.filter((_, j) => j !== i));
    };
    // 切换读取/写入/删除：写入值现在走 JSON 口，不再把读取字段搬成旧版逐字段
    // 写入配置；写→读仍把旧版写入字段带过去，方便旧画布查看。
    const switchSheetMode = (m: 'read' | 'write' | 'delete') => {
        if (m === sheetMode) return;
        if (sheetMode === 'write' && m === 'read') {
            data.onConfigChange('readFields', sheetRows.map((r) => r.field).join(';'));
        }
        data.onConfigChange('op', m);
        data.onSetSheetMode?.(m);
    };
    // 读取输出模式切换：命中第一条 ↔ 命中所有（只写「输出模式」键，引擎按它分流）。
    const switchReadOutput = (all: boolean) => {
        data.onConfigChange('outputMode', all ? 'all' : 'first');
    };
// StateColor 不做特殊预览：它就是表里的普通字段（写入字段/读取字段的一行），
    // 与 State、LastRemindedAt 等同等待遇，需要时作为「StateColor」字段读写即可。
    // 输入端 handle 在「输入」区块里逐行内嵌；这里不再单独渲染，避免重复。
    return (
        // 备注说明不再占用节点底部：hover 时用浏览器原生 tooltip 展示（子元素
        // 自带的 title 在其区域内优先，例如标题栏、来源文件行）。
        <div className="relative" title={node.description || undefined}>
        <Card
            className={cn(
                'w-[300px] overflow-visible gap-0 py-0',
                accentNode && 'border-2 border-emerald-400/70',
                deprecated && 'opacity-50',
                selected ? 'ring-4 ring-ring/70' : 'ring-1 ring-border/60',
                spotlightKeys && 'search-flash-card',
            )}
        >
            <CardHeader
                className={cn(
                    'grid-cols-[minmax(0,1fr)] gap-0 rounded-t-xl px-3 py-2',
                    accentNode ? 'bg-emerald-400/15' : 'bg-muted/50',
                )}
            >
                <div className="flex min-w-0 items-center gap-2">
                    {accentNode && (
                        <span aria-hidden="true" className="inline-block size-2 shrink-0 rounded-full bg-emerald-400" />
                    )}
                    {node.reportsDebug && (
                        <Bug
                            aria-label="该节点会上报 debug console"
                            className="size-3.5 shrink-0 text-muted-foreground"
                        />
                    )}
                    {editingTitle ? (
                        <input
                            autoFocus
                            className="min-w-0 flex-1 truncate rounded border border-input bg-transparent px-1 py-px font-mono text-sm outline-none nodrag"
                            value={draftTitle}
                            onChange={(e) => setDraftTitle(e.target.value)}
                            onBlur={() => {
                                setEditingTitle(false);
                                if (!cancelTitleRef.current) data.onRename?.(draftTitle);
                                cancelTitleRef.current = false;
                            }}
                            onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                                if (e.key === 'Escape') {
                                    cancelTitleRef.current = true;
                                    (e.target as HTMLInputElement).blur();
                                }
                            }}
                            onFocus={(e) => e.target.select()}
                            aria-label="节点名称"
                        />
                    ) : (
                        <CardTitle
                            className={cn('min-w-0 flex-1 cursor-text truncate px-1 font-mono text-sm nodrag', shotTitle && 'search-flash')}
                            onDoubleClick={(e) => {
                                e.stopPropagation();
                                setDraftTitle(data.customTitle ?? node.name);
                                setEditingTitle(true);
                            }}
                            title={
                                data.customTitle?.trim()
                                    ? `${node.name}${node.description ? '：' + node.description : ''}`
                                    : node.description
                            }
                        >
                            {data.customTitle?.trim() || node.name}
                        </CardTitle>
                    )}
                    <button
                        type="button"
                        onClick={data.onRemove}
                        className="ml-auto shrink-0 text-muted-foreground transition-colors hover:text-foreground nodrag"
                        aria-label="移除节点"
                    >
                        <X className="size-3.5" />
                    </button>
                </div>
            </CardHeader>
            <CardContent className="flex flex-col p-0 pt-0">
                {inputs.length > 0 && (
                    <section className="py-2">
                        <div className="pb-1.5 px-3 text-[10px] uppercase tracking-wider text-muted-foreground">
                            输入
                        </div>
                        {inputs.map((p) => (
                            <PortRow
                                key={p.name}
                                param={p}
                                nodeName={node.name}
                                exposed={exposed[p.name]}
                                onContextMenu={openParamMenu(p.name)}
                            />
                        ))}
                    </section>
                )}
                {isCond && (
                    <section className={cn('border-y border-border bg-muted/40 py-1.5', shotValue('rules') && 'search-flash')}>
                        <div className="px-3 pb-1 text-[10px] uppercase tracking-wider text-muted-foreground">规则</div>
                        {condRules.length === 0 ? (
                            <div className="px-3 pb-1 text-[10px] text-muted-foreground/50">
                                暂无规则，点下面的「＋ 添加规则」
                            </div>
                        ) : (
                            condRules.map((r, i) => (
                                <div
                                    key={`${r.name}-${i}`}
                                    role="button"
                                    tabIndex={0}
                                    onClick={(e) => {
                                        if ((e.target as HTMLElement).closest('.react-flow__handle')) return;
                                        setEditingRule(i);
                                    }}
                                    className="relative mx-2 mb-1.5 cursor-pointer rounded-md border border-border bg-card py-0.5 transition-colors hover:border-primary/40 nodrag"
                                >
                                    <div className="relative flex items-center gap-1.5 px-2 pt-0.5">
                                        <span
                                            className="min-w-0 truncate font-mono text-[11px] font-semibold"
                                            title={r.conds.length > 1 ? (r.match === 'any' ? '任意满足' : '全部满足') : undefined}
                                        >
                                            {r.name || '(未命名)'}
                                        </span>
                                        <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{node.returnType}</span>
                                        <PortHandle type="source" id={`out:${r.name}`} />
                                    </div>
                                    {r.conds.map((c, j) => (
                                        <div
                                            key={j}
                                            className="relative flex items-center gap-1 px-2 pt-0.5 text-[10.5px] text-foreground/80"
                                        >
                                            {condUsesExternal(c) && <PortHandle type="target" id={condHandle(i, j)} />}
                                            <span className="flex w-4 shrink-0 items-center justify-center rounded border border-border bg-muted/50 font-mono text-[9px] text-muted-foreground/80">
                                                {condIndexLabel(j)}
                                            </span>
                                            <span className="min-w-0 truncate">{c.field || '(字段)'}</span>
                                            <span className="shrink-0 text-muted-foreground">{condOpLabel(c.op)}</span>
                                            {condUsesExternal(c) ? (
                                                <span className="shrink-0 rounded border border-sky-300 bg-sky-50 px-1 text-[9px] text-sky-600">
                                                    外接输入
                                                </span>
                                            ) : (
                                                <span className="min-w-0 truncate">{c.value || '—'}</span>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            ))
                        )}
                        <button
                            type="button"
                            onClick={addCondRule}
                            className="mx-2 w-[calc(100%-16px)] rounded-md border border-dashed border-border py-1 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground nodrag"
                        >
                            ＋ 添加规则
                        </button>
                        {/* 「其他」出口：全部规则未命中时整包走这里（引擎 out:other）。 */}
                        <div className="relative mx-2 mb-1.5 flex items-center gap-1.5 rounded-md border border-dashed border-border bg-card py-0.5 pl-2 pr-3 text-[10.5px] text-muted-foreground">
                            <span className="min-w-0 truncate font-mono" title="全部未命中">其他</span>
                            <span className="shrink-0 text-[9.5px] text-muted-foreground/60">{node.returnType}</span>
                            <PortHandle type="source" id="out:other" />
                        </div>
                        {editingRule !== null && condRules[editingRule] && (
                            <CondRuleDialog
                                rule={condRules[editingRule]}
                                onClose={() => setEditingRule(null)}
                                onSave={(r) => saveCondRule(editingRule, r)}
                            />
                        )}
                    </section>
                )}
                {isSheet && (
                    <section className={cn('border-y border-border bg-muted/40 py-1.5', shotValue('matchFields') && 'search-flash')}>
                        <div className="flex items-center justify-between px-3 pb-1">
                            <span className="text-[10px] uppercase tracking-wider text-muted-foreground">
                                筛选字段
                            </span>
                            <button
                                type="button"
                                onClick={addFilterRow}
                                className="rounded px-1 text-[11px] text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary nodrag"
                                title="添加一个定位条件（从上游数据包取值的键）"
                            >
                                ＋ 添加
                            </button>
                        </div>
                        <div className="px-3 pb-1 text-[10px] text-muted-foreground/50">
                            取值来自上游数据包（分号多选任一命中，空 = 通配）；多条条件 AND，命中多条取第一条。
                        </div>
                        {filterRows.length === 0 ? (
                            <div className="px-3 pb-1 text-[10px] text-muted-foreground/50">
                                暂无条件（= 不筛选，通配全部）
                            </div>
                        ) : (
                            filterRows.map((row, i) => (
                                <div key={`${row.key}-${i}`} className="relative flex items-center gap-1.5 px-2 py-px text-xs">
                                    <select
                                        value={row.key}
                                        onChange={(e) =>
                                            persistFilterRows(
                                                filterRows.map((r, j) => (j === i ? { key: e.target.value } : r)),
                                            )
                                        }
                                        className="h-6 min-w-0 flex-1 rounded border border-input bg-transparent px-1 font-mono text-[10px] outline-none nodrag"
                                    >
                                        {filterKeyOptions.map((opt) => (
                                            <option key={opt} value={opt}>
                                                {opt}
                                            </option>
                                        ))}
                                    </select>
                                    <button
                                        type="button"
                                        onClick={() => removeFilterRow(i)}
                                        className="shrink-0 rounded px-1 text-muted-foreground transition-colors hover:text-destructive"
                                        aria-label="删除筛选条件"
                                    >
                                        ×
                                    </button>
                                </div>
                            ))
                        )}
                    </section>
                )}
                {sheetMode && (
                    <section className={cn('border-y border-border bg-muted/40 py-1.5', shotValue('op') && 'search-flash')}>
                        <div className="flex items-center gap-1.5 px-3">
                            <div
                                className="flex items-center overflow-hidden rounded-md border border-border text-[11px]"
                                role="group"
                                aria-label="Session Sheet 模式"
                            >
                {(['read', 'write', 'delete'] as const).map((m) => (
                    <button
                        key={m}
                        type="button"
                        onClick={() => switchSheetMode(m)}
                        className={cn(
                            'px-2 py-0.5 font-mono transition-colors nodrag',
                            sheetMode === m
                                ? m === 'read'
                                    ? 'bg-sky-500/25 text-sky-600'
                                    : m === 'write'
                                      ? 'bg-amber-500/25 text-amber-600'
                                      : 'bg-red-500/25 text-red-600'
                                : 'text-muted-foreground hover:bg-muted',
                        )}
                    >
                        {m === 'read' ? '读取' : m === 'write' ? '写入' : '删除'}
                    </button>
                ))}
            </div>
            <span className="truncate text-[10px] text-muted-foreground/70">
                {sheetMode === 'read'
                    ? sheetReadAll
                        ? '读取：筛出一批（数组）'
                        : '读取：命中第一条（逐字段）'
                    : sheetMode === 'write'
                      ? 'JSON 写入'
                      : '删整条记录'}
            </span>
        </div>
    </section>
)}
{sheetMode === 'read' && !sheetReadAll && (
    <section className="border-y border-border bg-sky-500/5 px-3 py-1.5 text-[10px] text-muted-foreground">
        读取模式：命中第一条——按选中的字段名查询该字段值，不写数据库。
    </section>
)}
{sheetMode === 'read' && (
    <section className="border-y border-border bg-muted/40 py-1.5">
        <div className="flex items-center gap-1.5 px-3 pb-1">
            <span className="text-[10px] uppercase tracking-wider text-muted-foreground">输出</span>
            <div className="flex items-center overflow-hidden rounded-md border border-border text-[11px]">
                {([false, true] as const).map((all) => (
                    <button
                        key={String(all)}
                        type="button"
                        onClick={() => switchReadOutput(all)}
                        className={cn(
                            'px-2 py-0.5 font-mono transition-colors nodrag',
                            sheetReadAll === all ? 'bg-sky-500/25 text-sky-600' : 'text-muted-foreground hover:bg-muted',
                        )}
                    >
                        {all ? '命中所有' : '命中第一条'}
                    </button>
                ))}
            </div>
        </div>
        {sheetReadAll && (
            <div className="px-3 pt-1 text-[10px] text-muted-foreground/70">
                命中所有：按上面「筛选字段」行筛出全部命中记录（值取自数据包，分号多选任一命中；包内该字段为空 = 该行通配）；输出固定为「数组」。
            </div>
        )}
    </section>
)}
{sheetMode === 'delete' && (
    <section className="border-y border-border bg-red-500/5 px-3 py-1.5 text-[10px] text-muted-foreground">
        删除模式：按筛选字段定位，命中删整条记录，未命中跳过；不读写任何字段。
    </section>
)}
                {isSheet && sheetMode === 'read' && !sheetReadAll && (
                    <section
                        className={cn(
                            'border-y border-border bg-muted/40 py-1.5',
                            (shotValue('readFields') || shotValue('outputMode')) && 'search-flash',
                        )}
                    >
                        <div className="flex items-center justify-between px-3 pb-1">
                            <span className="text-[10px] uppercase tracking-wider text-muted-foreground">
                                读取字段
                            </span>
                            <button
                                type="button"
                                onClick={addSheetRow}
                                className="rounded px-1 text-[11px] text-muted-foreground transition-colors hover:bg-primary/15 hover:text-primary nodrag"
                                title="添加一行字段"
                            >
                                ＋ 添加
                            </button>
                        </div>
                        {sheetRows.length === 0 ? (
                            <div className="px-3 pb-1 text-[10px] text-muted-foreground/50">
                                选择要读取的字段，每行一个输出
                            </div>
                        ) : (
                            sheetRows.map((row, i) => (
                                <div key={`${row.field}-${i}`} className="relative flex items-center gap-1.5 px-2 py-px text-xs">
                                    <select
                                        value={row.field}
                                        onChange={(e) => updateSheetRow(i, { field: e.target.value })}
                                        className="h-6 min-w-0 flex-1 rounded border border-input bg-transparent px-1 font-mono text-[10px] outline-none nodrag"
                                    >
                                        <option value="">(字段)</option>
                                        {sheetFieldOptions.map((opt) => (
                                            <option key={opt} value={opt}>
                                                {opt}
                                            </option>
                                        ))}
                                    </select>
                                    <span className="truncate text-[10px] text-muted-foreground/70">读取值</span>
                                    <button
                                        type="button"
                                        onClick={() => removeSheetRow(i)}
                                        className="shrink-0 rounded px-1 text-muted-foreground transition-colors hover:text-destructive"
                                        aria-label="删除字段行"
                                    >
                                        ×
                                    </button>
                                </div>
                            ))
                        )}
                    </section>
                )}
                {isSheet && sheetMode === 'write' && (
                    <section
                        className={cn(
                            'border-y border-border bg-muted/40 py-1.5',
                            (shotValue('writeValues') || shotValue('writeFields') || shotValue('newValues')) && 'search-flash',
                        )}
                    >
                        <div className="px-3 pb-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                            写入值
                        </div>
                        <div className="relative flex h-5 items-center gap-2 px-3 text-[11px]">
                            <PortHandle type="target" id="in:writeValues" />
                            <span
                                className="min-w-0 shrink truncate font-mono"
                                title="JSON 对象：字段名 → 值；now = 当前时间；+1 = 自增；{字段} = 取上游数据包的值"
                            >
                                写入值
                            </span>
                            <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">JSON</span>
                        </div>
                        <div className="px-3 pt-1 text-[10px] text-muted-foreground/60">
                            接一个常量（值类型 json）：字段名 → 值，如 {'{"State":"working"}'}；命中与新建共用同一份。
                        </div>
                        {legacyWrite && (
                            <div className="px-3 pt-1 text-[10px] text-muted-foreground/40">
                                旧版逐字段配置：{legacyWrite}（连上「写入值」后不再生效）
                            </div>
                        )}
                    </section>
                )}
                {isSheet && sheetMode === 'write' && (
                    <section
                        className={cn(
                            'border-y border-border bg-muted/40 px-3 py-1.5',
                            (shotValue('createIfMissing') || shotValue('createValues')) && 'search-flash',
                        )}
                    >
                        <div className="flex items-center justify-between gap-2">
                            <span
                                className="text-[11px] text-muted-foreground"
                                title="定位不到记录时，按 sessionID / agentType / hostID 新建一条；写入值与下方「新建补充」一起写入，重复字段以写入值优先"
                            >
                                无记录则新建
                            </span>
                            <button
                                type="button"
                                role="switch"
                                aria-checked={sheetCreateOn}
                                onClick={() => data.onConfigChange('createIfMissing', String(!sheetCreateOn))}
                                className={cn(
                                    'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors nodrag',
                                    sheetCreateOn ? 'bg-primary' : 'bg-input',
                                )}
                            >
                                <span
                                    className={cn(
                                        'inline-block size-3 rounded-full bg-background shadow transition-transform',
                                        sheetCreateOn ? 'translate-x-3.5' : 'translate-x-0.5',
                                    )}
                                />
                            </button>
                        </div>
                        {sheetCreateOn && (
                            <div className="relative mt-1.5 flex h-5 items-center gap-2 text-[11px]">
                                <PortHandle type="target" id="in:createValues" />
                                <span
                                    className="min-w-0 shrink truncate font-mono"
                                    title="JSON 对象：仅新建时额外写入的字段；与写入值重复时写入值优先"
                                >
                                    新建补充
                                </span>
                                <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">JSON</span>
                            </div>
                        )}
                        <div className="pt-1 text-[10px] text-muted-foreground/60">
                            {sheetCreateOn
                                ? '新建补充：接常量（值类型 json）给出仅新建时的字段，如 {"ProgressPercent":"0"}；与写入值重复时写入值优先。'
                                : '定位不到记录时跳过本次写入。'}
                        </div>
                    </section>
                )}
                {isRemind && (
                    <section
                        className={cn(
                            'border-y border-border bg-muted/40 py-1.5',
                            (shotValue('remindSource') || shotValue('remindText')) && 'search-flash',
                        )}
                    >
                        <div className="flex items-center px-3">
                            <div
                                className="flex items-center overflow-hidden rounded-md border border-border text-[11px]"
                                role="group"
                                aria-label="提醒来源"
                            >
                                {remindSources.map((s) => (
                                    <button
                                        key={s}
                                        type="button"
                                        onClick={() => data.onConfigChange('remindSource', s)}
                                        className={cn(
                                            'px-2 py-0.5 font-mono transition-colors nodrag',
                                            remindMode === s
                                                ? 'bg-primary/20 text-primary'
                                                : 'text-muted-foreground hover:bg-muted',
                                        )}
                                    >
                                        {REMIND_LABELS[s] ?? s}
                                    </button>
                                ))}
                            </div>
                        </div>
                        {remindMode === 'manual' ? (
                            <textarea
                                value={values['remindText'] === undefined ? remindTextDefault : vtext('remindText')}
                                onChange={(e) => data.onConfigChange('remindText', e.target.value)}
                                rows={4}
                                placeholder={remindTextDefault || '提醒正文'}
                                className="mx-2 mt-1.5 block w-[calc(100%-16px)] overflow-y-auto rounded-md border border-input bg-transparent px-2 py-1 text-[11px] leading-snug outline-none nodrag nowheel"
                            />
                        ) : (
                            <textarea
                                readOnly
                                rows={4}
                                value={
                                    remindMode === 'supervisor'
                                        ? (remindTemplates?.monitor ?? '')
                                        : (remindTemplates?.progress ?? '')
                                }
                                placeholder="读取设置页文案失败，发送时用内置默认文案"
                                className="mx-2 mt-1.5 block w-[calc(100%-16px)] cursor-default overflow-y-auto rounded-md border border-input bg-transparent px-2 py-1 text-[11px] leading-snug text-muted-foreground outline-none nodrag nowheel"
                            />
                        )}
                        <div className="px-3 pt-1 text-[10px] text-muted-foreground/50">
                            {remindMode === 'manual'
                                ? '按上面填写的正文原样发送。'
                                : '发送设置页配置的同名文案，发送时按会话渲染变量。'}
                        </div>
                    </section>
                )}
                {!isSheet && visibleConfigs.length > 0 && (
                    <section className="border-y border-border bg-muted/40 py-1.5">
                        <div className="px-3 pb-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                            配置
                        </div>
                        {visibleConfigs.map((p) => (
                            <div
                                key={p.name}
                                className={cn(
                                    'flex items-center gap-1.5 px-2 py-px text-xs',
                                    exposed[p.name] && 'bg-emerald-500/10',
                                    shotValue(p.name) && 'search-flash',
                                )}
                                onContextMenu={openParamMenu(p.name)}
                            >
                                <span
                                    className={cn(
                                        'min-w-14 shrink-0 whitespace-nowrap font-mono text-[10px]',
                                        exposed[p.name] ? 'text-emerald-700' : 'text-muted-foreground',
                                    )}
                                    title={p.help || p.name}
                                >
                                    {labelOf(p.name)}
                                </span>
                                <div className="min-w-0 flex-1">
                                    {exposed[p.name] ? (
                                        <PromotedChip exposed={exposed[p.name]} fallback={p.defaultText} />
                                    ) : node.name === 'Constant' && vtext('valueType').trim() === 'json' && p.name === 'value' ? (
                                        <textarea
                                            rows={3}
                                            value={values[p.name] === undefined ? (p.defaultText || '') : vtext(p.name)}
                                            placeholder='{"State":"working"}'
                                            onChange={(e) => data.onConfigChange(p.name, e.target.value)}
                                            className="block w-full resize-y rounded-md border border-input bg-transparent px-2 py-1 font-mono text-[10px] leading-snug outline-none nodrag nowheel"
                                        />
                                    ) : (
                                        <ConfigControl
                                            param={p}
                                            value={values[p.name] === undefined ? undefined : vtext(p.name)}
                                            onChange={(v) => data.onConfigChange(p.name, v)}
                                        />
                                    )}
                                </div>
                            </div>
                        ))}
                    </section>
                )}
{!isCond && node.returnType && (
                    <section className="border-t border-border py-2">
                        <div className="pb-1.5 px-3 text-[10px] uppercase tracking-wider text-muted-foreground">
                            {/* Foreach / 查询 EYE 不是决策分流，出口区叫「输出」；条件/循环保留「分流」。 */}
                            {node.name === 'Foreach' || node.name === 'Query Eye' || node.name === 'QueryEye'
                                ? '输出'
                                : node.outs && node.outs.length > 0 || (data.routeHandles && data.routeHandles.length > 0)
                                  ? '分流'
                                  : '输出'}
                        </div>
                        {node.outs && node.outs.length > 0 ? (
                            node.outs.map((o) => (
                                <div key={o.name} className="relative flex h-5 items-center justify-end gap-1 px-3 pr-5 text-[11px]">
                                    <PortHandle type="source" id={`out:${o.name}`} />
                                    <span className="min-w-0 truncate font-mono" title={o.name}>{OUT_NAME_LABELS[`${node.name}:${o.name}`] ?? o.name}</span>
                                    <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{OUT_TYPE_LABELS[`${node.name}:${o.name}`] ?? typeLabelOf(node.returnType)}</span>
                                </div>
                            ))
                        ) : data.routeHandles && data.routeHandles.length > 0 ? (
                            data.routeHandles.map((name) => (
                                <div key={name} className="relative flex h-5 items-center justify-end gap-1 px-3 pr-5 text-[11px]">
                                    <PortHandle type="source" id={`out:${name}`} />
                                    <span className="min-w-0 truncate font-mono" title={name}>{name}</span>
                                    <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{node.returnType}</span>
                                </div>
                            ))
                        ) : sheetMode === 'read' && sheetReadAll ? (
                            <div className="relative flex h-5 items-center justify-end gap-1 px-3 pr-5 text-[11px]">
                                <PortHandle type="source" id="out" />
                                <span className="shrink-0 font-mono">所有命中的 session 数据</span>
                                <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">数组</span>
                            </div>
                        ) : sheetMode === 'read' ? (
                            <>
                                <div className="relative flex h-5 items-center justify-end gap-1 px-3 pr-5 text-[11px]">
                                    <PortHandle type="source" id="out" />
                                    <span className="shrink-0 font-mono">命中的第一条 session 数据</span>
                                    <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{node.returnType}</span>
                                </div>
                                {sheetRows.map((r) => (
                                    <div key={`read-${r.field}`} className="relative flex h-5 items-center justify-end gap-1 px-3 pr-5 text-[11px]">
                                        <PortHandle type="source" id={`out:${r.field || '_'}`} />
                                        <span className="min-w-0 truncate font-mono" title={r.field || '(未选字段)'}>{r.field || '(未选字段)'}</span>
                                        <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{node.returnType}</span>
                                    </div>
                                ))}
                            </>
                        ) : sheetMode === 'write' ? (
                            <div className="relative flex h-5 items-center justify-end gap-1 px-3 pr-5 text-[11px]">
                                <PortHandle type="source" id="out" />
                                <span className="min-w-0 truncate font-mono">动作执行结果</span>
                                <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{node.returnType}</span>
                            </div>
                        ) : sheetMode === 'delete' ? (
                            <div className="relative flex h-5 items-center justify-end gap-1 px-3 pr-5 text-[11px]">
                                <PortHandle type="source" id="out" />
                                <span className="min-w-0 truncate font-mono">动作执行结果</span>
                                <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{node.returnType}</span>
                            </div>
                        ) : (
                            <div className="relative flex h-5 items-center justify-end gap-1 px-3 pr-5 text-[11px]">
                                <PortHandle type="source" id="out" />
                                <span className="min-w-0 truncate font-mono" title="result">
                                    {OUTPUT_LABELS[node.name] ?? 'result'}
                                </span>
                                <span className="shrink-0 truncate text-[10px] text-muted-foreground/60">{typeLabelOf(node.returnType)}</span>
                            </div>
                        )}
                    </section>
                )}
                <div
                    className="truncate px-3 pb-1 text-[9px] text-muted-foreground/50"
                    title={node.filePath}
                >{node.filePath.split('/').pop()}</div>
            </CardContent>
        </Card>
        {paramMenu && (
            <ParamMenu
                at={{ x: paramMenu.x, y: paramMenu.y }}
                title={`${data.customTitle ?? node.name} · ${paramLabelOf(paramMenu.param)}`}
                exposed={exposed[paramMenu.param]}
                canExpose={!!data.hasParent}
                onClose={() => setParamMenu(null)}
                onExpose={() => {
                    setParamMenu(null);
                    data.onExposeParam?.(paramMenu.param);
                }}
                onUnexpose={() => {
                    setParamMenu(null);
                    data.onUnexposeParam?.(paramMenu.param);
                }}
                onFocusParent={() => {
                    setParamMenu(null);
                    data.onFocusParent?.();
                }}
            />
        )}
        {/* 废弃节点：对应函数已从源码删除（历史画布残留）。整卡右上→左下斜线
            + 角标；引擎构建时跳过该节点（data.deprecated 已落盘）。 */}
        {deprecated && (
            <div
                className="pointer-events-none absolute inset-0 z-10"
                title="已废弃：对应的节点函数已删除，执行时跳过。可手动删除该节点。"
            >
                <svg className="h-full w-full text-destructive" preserveAspectRatio="none" viewBox="0 0 100 100">
                    <line x1="100" y1="0" x2="0" y2="100" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" />
                </svg>
                <span className="absolute right-1.5 top-1.5 rounded bg-destructive/15 px-1 py-px text-[9px] font-semibold text-destructive">
                    已废弃
                </span>
            </div>
        )}
        </div>
    );
}