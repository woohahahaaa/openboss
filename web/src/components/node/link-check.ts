// 画布参数值模型 + 旧暴露链接的过渡容错。
//
// 历史沿革：编组参数提升（容器 data.exposed[] + 内部值 {"$expose":"e1"} 链接
// 对象）的前端整套机制（渲染 / 提升 / 取消提升 / 复制重发号 / 完整性校验）
// 已移除——参数一律按普通字面量处理，容器面板上的「内部参数」直接写成员。
//
// 过渡期容错：画布里若还残留 {"$expose":…} 对象（画布迁移尚未把值内联），
// 前端只做只读展示（灰色「由父级提供」），绝不解析、绝不改写、也绝不崩。
// 引擎侧也不再解析（取值一律按字面量，链接形态 = 空串），只在构建时校验链接
// 完整性（悬空 / 类型 / 循环提升，兜住存量旧画布），规则见
// center/internal/nodelogic/base/expose.go。
//
// 纯逻辑（无 React 依赖），UI 侧只在 function-node / group / foreach-node /
// trigger-node / flow-canvas 里读取。

import type { Node } from '@xyflow/react';

/** 链接对象：参数值指向某个祖先容器面板上的暴露项（历史形态）。 */
export type ExposeLink = { $expose: string };

/** 画布上的一个参数值：字面量字符串，或历史链接对象（只读容错）。 */
export type ParamValue = string | ExposeLink;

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
    if (n.type === 'trigger') return (typeof d.title === 'string' && d.title) || n.id;
    const fn = d.node as { name?: string } | undefined;
    return fn?.name || (typeof d.title === 'string' && d.title) || n.id;
}

/** nodeParentId 成员归属的父容器 id（顶层节点 / 端口节点没有）。 */
export function nodeParentId(n: Node | undefined): string | undefined {
    if (!n) return undefined;
    const p = (n.data ?? {})['parent'];
    return typeof p === 'string' && p ? p : undefined;
}

/** paramValues 读节点的画布配置值表。 */
export function paramValues(n: Node | undefined): Record<string, ParamValue> {
    if (!n) return {};
    const v = (n.data ?? {})['values'];
    return (v && typeof v === 'object' ? v : {}) as Record<string, ParamValue>;
}
