// 画布参数值模型。
//
// 编组参数提升（容器面板暴露项 + 内部值链接对象）的前端整套机制已整体移除
// ——参数一律按普通字面量处理，容器面板上的「内部参数」直接写成员。
//
// 纯逻辑（无 React 依赖），UI 侧只在 function-node / group / foreach-node /
// trigger-node / flow-canvas 里读取。

import type { Node } from '@xyflow/react';

/** 画布上的一个参数值：字面量字符串。 */
export type ParamValue = string;

type NodeData = Record<string, unknown>;

/** valueText 取参数值的字面量文本（空 → 空串）。 */
export function valueText(v: ParamValue | undefined): string {
    return typeof v === 'string' ? v : '';
}

/** withNickname 读节点 data 的迁移兜底：旧存档只有历史键 customTitle 时，
 *  把值搬到 nickname（空/空白则不写该键），并丢掉历史键；已有 nickname 的
 *  原样返回（历史键一并清掉）。只读入参，返回原对象或迁移后的新对象。 */
export function withNickname(data: Record<string, unknown>): Record<string, unknown> {
    if (!('customTitle' in data)) return data;
    const { customTitle, ...rest } = data;
    if ('nickname' in rest) return rest;
    const legacy = typeof customTitle === 'string' ? customTitle.trim() : '';
    return legacy ? { ...rest, nickname: legacy } : rest;
}

/** nodeLabelOf 节点卡片显示名（昵称优先；编组/容器回落标题，函数节点回落节点名）。 */
export function nodeLabelOf(n: Node | undefined): string {
    if (!n) return '';
    const d = (n.data ?? {}) as NodeData;
    const nickname = typeof d.nickname === 'string' ? d.nickname.trim() : '';
    if (nickname) return nickname;
    if (n.type === 'foreach') return d.loopKind ? 'loop' : 'foreach';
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
