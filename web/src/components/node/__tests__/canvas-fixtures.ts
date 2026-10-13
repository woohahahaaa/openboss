// 测试夹具：出厂画布（真数据）与 @ui 源码里的声明。
//
// 画布侧的单测要拿真数据取证（迁移前后的 rules、组行数据、行模板），这些读数都
// 集中在这里——桥与渲染器的测试文件只按名字取用，不各读一份。

import fs from 'node:fs';
import path from 'node:path';
import {
    parseUILayout,
    repeatTargetsOf,
    type UIGroupRows,
    type UIGroupRowsMap,
    type UILayoutGroup,
} from '@/components/node/ui-spec';

/** 仓库根（测试文件在 web/src/components/node/__tests__/）。 */
export const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..');

/** 出厂画布：引擎内嵌的那份（default-flow.json）。 */
export const FLOW_PATH = path.join(REPO_ROOT, 'center/internal/topologystore/default-flow.json');

/** readUiBlock 从 Go 源文件的注释里取 @ui JSON 块（扫描器同一套口径：逐行剥掉
 *  `//`，JSON.parse 整块）——行模板是数据，测试直接以源码为准。 */
export function readUiBlock(file: string): { layout?: unknown; groups?: unknown } {
    const text = fs.readFileSync(file, 'utf8');
    const at = text.indexOf('@ui {');
    if (at < 0) throw new Error(`${file}: 没有 @ui 块`);
    const body: string[] = [];
    for (const line of text.slice(text.lastIndexOf('\n', at) + 1).split('\n')) {
        const m = /^\s*\/\/\s?(.*)$/.exec(line);
        if (!m) break;
        body.push(m[1]);
    }
    return JSON.parse(body.join('\n').replace(/^@ui\s*/, '')) as { layout?: unknown; groups?: unknown };
}

/** 条件节点的 @ui 声明（摘自 center/internal/nodelogic/condition.go）。 */
export function conditionUI(): { layout?: unknown; groups?: unknown } {
    return readUiBlock(path.join(REPO_ROOT, 'center/internal/nodelogic/condition.go'));
}

/** 条件节点 groups 里的 branches 组。 */
export function condGroup(): UILayoutGroup {
    const group = repeatTargetsOf(parseUILayout(conditionUI()))['rules'];
    if (!group) throw new Error('Condition 的 @ui 缺 rules repeat 目标');
    return group;
}

/** 真画布里的 Condition 实例（id + rules 文本 + 已落的组行数据）。 */
export function conditionInstances(): Array<{ id: string; rules: string; groupRows?: unknown }> {
    const doc = JSON.parse(fs.readFileSync(FLOW_PATH, 'utf8')) as {
        nodes: Array<{ id: string; data?: Record<string, unknown> }>;
    };
    const out: Array<{ id: string; rules: string; groupRows?: unknown }> = [];
    for (const n of doc.nodes) {
        const def = n.data?.['node'] as Record<string, unknown> | undefined;
        if (!def || def['name'] !== 'Condition') continue;
        const values = (n.data?.['values'] ?? {}) as Record<string, string>;
        out.push({ id: n.id, rules: values['rules'] ?? '', groupRows: n.data?.['groupRows'] });
    }
    return out;
}

/** stripJsonWhitespace 去掉 JSON 字符串字面量之外的空白（「逐字节等价（除空白）」的
 *  比较口径）。 */
export function stripJsonWhitespace(text: string): string {
    let out = '';
    let inStr = false;
    let esc = false;
    for (const ch of text) {
        if (inStr) {
            out += ch;
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') {
            inStr = true;
            out += ch;
            continue;
        }
        if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r') continue;
        out += ch;
    }
    return out;
}

/** rowsOf 手写组行数据：[[行 key, 格子值], …]。 */
export function rowsOf(pairs: Array<[string, Record<string, string>]>, seq = pairs.length): UIGroupRows {
    return { seq, rows: pairs.map(([id, values]) => ({ id, values })) };
}

/** groupRowsOfNode 从画布节点 data 里取一个节点的组行数据（没有则空对象）。 */
export function groupRowsOfNode(groupRows: unknown): UIGroupRowsMap {
    const raw = (groupRows as Record<string, unknown> | undefined)?.['rules'] as UIGroupRows | undefined;
    return raw ? { rules: raw } : {};
}
