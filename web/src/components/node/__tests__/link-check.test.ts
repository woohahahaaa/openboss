// link-check.ts 纯逻辑单测：旧存档的 nickname 迁移（历史键 customTitle →
// nickname，空则不写）与节点显示名回落。全部用普通对象当输入，不挂 React。

import { describe, expect, it } from 'vitest';
import type { Node } from '@xyflow/react';
import { nodeLabelOf, withNickname } from '@/components/node/link-check';

function node(type: string, id: string, data: Record<string, unknown> = {}): Node {
    return { id, type, position: { x: 0, y: 0 }, data } as unknown as Node;
}

describe('withNickname', () => {
    it('只有历史键 customTitle：值搬到 nickname，历史键丢掉', () => {
        const out = withNickname({ title: 'T', customTitle: '入口 1' });
        expect(out).toEqual({ title: 'T', nickname: '入口 1' });
        expect('customTitle' in out).toBe(false);
    });

    it('历史键为空/纯空白：不写 nickname，只丢历史键', () => {
        expect(withNickname({ customTitle: '' })).toEqual({});
        expect(withNickname({ customTitle: '   ' })).toEqual({});
    });

    it('已有 nickname：原样保留，历史键一并清掉', () => {
        const out = withNickname({ nickname: '', customTitle: '旧名' });
        expect(out).toEqual({ nickname: '' });
        expect('customTitle' in out).toBe(false);
    });

    it('没有历史键：原对象原样返回（幂等，不产生新对象）', () => {
        const data = { nickname: '我的节点', values: {} };
        expect(withNickname(data)).toBe(data);
    });
});

describe('nodeLabelOf', () => {
    it('nickname 优先，空串回落节点名 / 容器标题', () => {
        expect(nodeLabelOf(node('function', 'f1', { node: { name: 'Constant' }, nickname: '  我的常量  ' }))).toBe('我的常量');
        expect(nodeLabelOf(node('function', 'f1', { node: { name: 'Constant' }, nickname: '' }))).toBe('Constant');
        expect(nodeLabelOf(node('group', 'g1', { title: '重查循环', nickname: '' }))).toBe('重查循环');
    });
});
