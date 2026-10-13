// 编组参数提升（Promote / Expose to Parent）——前端共享的模型 + 链接完整性校验。
//
// 与后端 center/internal/nodelogic/base/expose.go 完全同一套规则：
//   容器 data.exposed[]        面板上的暴露参数（值的唯一归属地）
//   内部节点 data.values[参数]  {"$expose":"<id>"} 链接对象（执行期由引擎解析）
//
// cycle-check.ts 管自循环链路，这里管暴露链接——两者并列，都是画布校验模块：
// 悬空 id / 类型不匹配（告警级，画布照跑）/ 循环提升（硬错误，引擎拒绝构建）。
//
// 纯逻辑（无 React 依赖），便于单测；UI 侧只在 function-node / group /
// foreach-node / flow-canvas 里渲染与写值。

import type { Node } from '@xyflow/react';
import type { ParamInfo } from '@/lib/topologyTypes';

/** 链接对象：参数值指向某个祖先容器面板上的暴露项。 */
export type ExposeLink = { $expose: string };

/** 画布上的一个参数值：字面量字符串，或链接对象。 */
export type ParamValue = string | ExposeLink;

/** 容器面板上的一条暴露参数（data.exposed[]）。 */
export interface ExposedParam {
    id: string;
    label?: string;
    /** 面板控件类型：string | number | bool | enum | json（与后端同口径）。 */
    type?: string;
    value?: string;
    /** type=enum 时的候选项（从源参数声明复制）。 */
    enum?: string[];
    /** 悬浮说明（从源参数声明复制）。 */
    help?: string;
    /** 取消暴露 / 悬空链接时的回落值（源参数声明默认值）。 */
    default?: string;
    /** 仅作溯源与「跳转到父级」提示。 */
    src?: { node?: string; param?: string };
}

/** 一条链接完整性问题的类型：与后端 LinkIssue.Kind 同字面量。 */
export type LinkIssueKind = 'dangling' | 'type_mismatch' | 'cycle';

export interface LinkIssue {
    nodeId: string;
    node: string;
    param: string;
    kind: LinkIssueKind;
    /** 硬错误：引擎会拒绝构建（循环提升）。 */
    hard: boolean;
    text: string;
}

/** 某个参数被提升后的解析结果（给只读渲染用）。 */
export interface ExposedRef {
    entry: ExposedParam;
    /** 承载暴露项的容器（悬空时 undefined）。 */
    owner?: Node;
    /** 悬空：没有任何祖先容器暴露这个 id（父级删了/改号了）。 */
    dangling?: boolean;
}

type NodeData = Record<string, unknown>;

export function isExposeLink(v: unknown): v is ExposeLink {
    return !!v && typeof v === 'object' && typeof (v as ExposeLink)['$expose'] === 'string';
}

/** exposeIdOf 取参数值的链接目标；字面量 / 空返回 null。 */
export function exposeIdOf(v: ParamValue | undefined): string | null {
    return isExposeLink(v) ? v['$expose'] : null;
}

/** valueText 取参数值的字面量文本（链接对象 / 空 → 空串）。 */
export function valueText(v: ParamValue | undefined): string {
    return typeof v === 'string' ? v : '';
}

/** nodeLabelOf 节点卡片显示名（自定义名优先；编组/容器回落标题，函数节点回落节点名）。 */
export function nodeLabelOf(n: Node | undefined): string {
    if (!n) return '';
    const d = (n.data ?? {}) as NodeData;
    const custom = typeof d.customTitle === 'string' ? d.customTitle.trim() : '';
    if (custom) return custom;
    if (n.type === 'foreach') return d.loopKind ? 'Loop' : 'Foreach';
    if (n.type === 'group') return (typeof d.title === 'string' && d.title) || n.id;
    const fn = d.node as { name?: string } | undefined;
    return fn?.name || (typeof d.title === 'string' && d.title) || n.id;
}

/** nodeParentId 成员归属的父容器 id（顶层节点 / 端口节点没有）。 */
export function nodeParentId(n: Node | undefined): string | undefined {
    if (!n) return undefined;
    const p = (n.data ?? {})['parent'];
    return typeof p === 'string' && p ? p : undefined;
}

/** containerExposed 读容器的暴露参数清单（缺省 = 空数组）。 */
export function containerExposed(n: Node | undefined): ExposedParam[] {
    if (!n) return [];
    const list = (n.data ?? {})['exposed'];
    if (!Array.isArray(list)) return [];
    return list.filter((x): x is ExposedParam => !!x && typeof x === 'object' && typeof (x as ExposedParam).id === 'string');
}

/** paramValues 读节点的画布配置值表。 */
export function paramValues(n: Node | undefined): Record<string, ParamValue> {
    if (!n) return {};
    const v = (n.data ?? {})['values'];
    return (v && typeof v === 'object' ? v : {}) as Record<string, ParamValue>;
}

/** declaredParams 读节点函数声明的参数（扫描器写进 data.node.params）。 */
function declaredParams(n: Node | undefined): ParamInfo[] {
    const fn = (n?.data ?? {})['node'] as { params?: ParamInfo[] } | undefined;
    return fn?.params ?? [];
}

/** widgetTypeOf 把声明的参数类型归成面板控件类型（与后端 widgetType 同口径）。 */
export function widgetTypeOf(param: ParamInfo | undefined): string {
    if (!param) return 'string';
    if (param.enum && param.enum.length > 0) return 'enum';
    const t = (param.type ?? '').toLowerCase();
    if (t.includes('bool')) return 'bool';
    if (t.includes('int') || t.includes('float') || t.includes('number')) return 'number';
    if (t.includes('map[') || t.includes('struct{') || t === 'json') return 'json';
    return 'string';
}

/** typeCompatible 面板控件类型能否承载声明参数的取值域（与后端同一条表）：
 *  画布上的值一律是文本（string 永远收得住）；反过来枚举/布尔/数字/JSON
 *  参数的面板控件必须同族或退化成文本框，否则值是收不住的。 */
export function typeCompatible(declared: string, exposed: string): boolean {
    if (declared === exposed) return true;
    switch (declared) {
        case 'string':
            return true;
        case 'enum':
            return exposed === 'string';
        case 'bool':
            return exposed === 'string' || exposed === 'enum';
        case 'number':
            return exposed === 'string' || exposed === 'number' || exposed === 'enum';
        case 'json':
            return exposed === 'string';
        default:
            return true;
    }
}

/** resolveExpose 沿 data.parent 往上找承载该暴露 id 的容器（第一个命中的赢，
 *  与引擎解析同一套走法）。 */
export function resolveExpose(nodes: Node[], nodeId: string, exposeId: string): { entry: ExposedParam; owner: Node } | null {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const seen = new Set<string>();
    let pid = nodeParentId(byId.get(nodeId));
    while (pid && !seen.has(pid)) {
        seen.add(pid);
        const owner = byId.get(pid);
        if (!owner) return null;
        const hit = containerExposed(owner).find((e) => e.id === exposeId);
        if (hit) return { entry: hit, owner };
        pid = nodeParentId(owner);
    }
    return null;
}

/** exposedParamsOf 汇总一个节点里「已被提升」的参数：参数名 → 解析结果
 *  （悬空的也列出来，前端用琥珀色提示 + 回落默认值渲染）。 */
export function exposedParamsOf(nodes: Node[], n: Node): Record<string, ExposedRef> {
    const out: Record<string, ExposedRef> = {};
    for (const [param, v] of Object.entries(paramValues(n))) {
        const id = exposeIdOf(v);
        if (!id) continue;
        const hit = resolveExpose(nodes, n.id, id);
        out[param] = hit ? { entry: hit.entry, owner: hit.owner } : { entry: { id }, dangling: true };
    }
    return out;
}

/** isAncestorOf 报告 maybeAncestor 是否在 target 的容器链上（沿 parent 上溯）。 */
function isAncestorOf(nodes: Node[], maybeAncestor: string, target: string): boolean {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const seen = new Set<string>();
    let pid = nodeParentId(byId.get(target));
    while (pid && !seen.has(pid)) {
        if (pid === maybeAncestor) return true;
        seen.add(pid);
        pid = nodeParentId(byId.get(pid));
    }
    return false;
}

/** linkIssues 画布链接完整性校验（与后端 base.ValidateExposeLinks 同一套规则）。
 *  悬空 / 类型不匹配是告警（画布照跑，悬空按声明默认值回落）；循环提升是硬
 *  错误（后端拒绝构建）。 */
export function linkIssues(nodes: Node[]): LinkIssue[] {
    const out: LinkIssue[] = [];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    for (const n of nodes) {
        for (const [param, v] of Object.entries(paramValues(n))) {
            const id = exposeIdOf(v);
            if (!id) continue;
            const hit = resolveExpose(nodes, n.id, id);
            if (!hit) {
                out.push({
                    nodeId: n.id,
                    node: nodeLabelOf(n),
                    param,
                    kind: 'dangling',
                    hard: false,
                    text: `节点「${nodeLabelOf(n)}」的参数 ${param} 链接到 ${id}，但没有任何祖先容器暴露这个 id（悬空链接按声明默认值执行）`,
                });
                continue;
            }
            const declared = declaredParams(n).find((p) => p.name === param);
            if (declared && hit.entry.type && !typeCompatible(widgetTypeOf(declared), hit.entry.type)) {
                out.push({
                    nodeId: n.id,
                    node: nodeLabelOf(n),
                    param,
                    kind: 'type_mismatch',
                    hard: false,
                    text: `容器「${nodeLabelOf(hit.owner)}」的暴露参数 ${hit.entry.id} 是 ${hit.entry.type} 控件，但节点「${nodeLabelOf(n)}」的参数 ${param} 是 ${widgetTypeOf(declared)}——面板控件收不住这个参数的取值`,
                });
            }
        }
        for (const entry of containerExposed(n)) {
            const src = (entry.src?.node ?? '').trim();
            if (!src || !byId.has(src)) continue;
            if (src === n.id || isAncestorOf(nodes, src, n.id)) {
                out.push({
                    nodeId: n.id,
                    node: nodeLabelOf(n),
                    param: entry.id,
                    kind: 'cycle',
                    hard: true,
                    text: `容器「${nodeLabelOf(n)}」的暴露参数 ${entry.label ?? entry.id} 的来源在它自己内部——把容器的参数提升给它内部的容器会形成循环提升`,
                });
            }
        }
    }
    return out;
}

/** nextExposeId 发一个画布内未占用的暴露 id（e1 / e2 / …，与出厂画布同形）。 */
export function nextExposeId(taken: Iterable<string>): string {
    const used = new Set(taken);
    for (let i = 1; ; i += 1) {
        const id = `e${i}`;
        if (!used.has(id)) return id;
    }
}

/** allExposeIds 列出画布上已占用的全部暴露 id。 */
export function allExposeIds(nodes: Node[]): Set<string> {
    const out = new Set<string>();
    for (const n of nodes) for (const e of containerExposed(n)) out.add(e.id);
    return out;
}

/** entryLinkCount 面板上的暴露项被多少个内部参数引用（删除提示 / 「N 条链接会回落」）。 */
export function entryLinkCount(nodes: Node[], exposeId: string): number {
    let count = 0;
    for (const n of nodes) {
        for (const v of Object.values(paramValues(n))) {
            if (exposeIdOf(v) === exposeId) count += 1;
        }
    }
    return count;
}

/** remapExposedForCopy 复制 / 粘贴（跨画布同理）：给被复制子树里的容器
 *  exposed[].id 重新发号，并把子树里指向这些 id 的 {"$expose":…} 与
 *  exposed[].src.node 同步重映射。导出 / 导入保持 JSON 原样（id 只需单张
 *  画布内唯一），不经过这里。
 *
 *  nodesIn 是复制出来的原始节点（data 已深拷贝）；idMap 是旧节点 id → 新节点
 *  id；taken 是目标画布上已占用的暴露 id（发号不撞车）。返回新数组，不改入参。 */
export function remapExposedForCopy(
    nodesIn: Array<Record<string, unknown>>,
    idMap: Map<string, string>,
    taken: Iterable<string> = [],
): Array<Record<string, unknown>> {
    const used = new Set(taken);
    const minted = new Map<string, string>();
    const mint = (old: string): string => {
        const hit = minted.get(old);
        if (hit) return hit;
        const id = nextExposeId(used);
        used.add(id);
        minted.set(old, id);
        return id;
    };
    // 第一趟：给所有被复制容器的暴露项发号（内部节点的链接可能排在这些容器
    // 前面，必须先发完号再改值）。
    const cloned = nodesIn.map((raw) => ({
        ...raw,
        data: { ...((raw.data as Record<string, unknown>) ?? {}) } as Record<string, unknown>,
    }));
    for (const raw of cloned) {
        const list = raw.data.exposed;
        if (!Array.isArray(list) || list.length === 0) continue;
        raw.data.exposed = (list as ExposedParam[]).map((e) => ({ ...e, id: mint(e.id) }));
    }
    // 第二趟：溯源指向新节点 id；子树里指向这些暴露项的链接换成新号。
    return cloned.map((raw) => {
        const data = raw.data;
        if (Array.isArray(data.exposed) && data.exposed.length > 0) {
            data.exposed = (data.exposed as ExposedParam[]).map((e) => ({
                ...e,
                src: e.src ? { node: idMap.get(e.src.node ?? '') ?? e.src.node, param: e.src.param } : e.src,
            }));
        }
        const values = data.values as Record<string, ParamValue> | undefined;
        if (values && typeof values === 'object') {
            const next: Record<string, ParamValue> = {};
            for (const [k, v] of Object.entries(values)) {
                const id = exposeIdOf(v);
                const remapped = id ? minted.get(id) : undefined;
                next[k] = remapped ? { $expose: remapped } : v;
            }
            data.values = next;
        }
        return raw;
    });
}
