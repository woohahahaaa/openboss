// node-ui.ts 纯逻辑单测：结构判定（触发器容器 / 触发器作用域）与渲染契约
// （nodeUIOf / widgetOf）。全部用最小画布快照当输入，不挂 React、不碰 DOM。

import { describe, expect, it } from 'vitest';
import type { Node } from '@xyflow/react';
import type { FunctionNode, ParamInfo } from '@/lib/topologyTypes';
import { derivedParamsOf, inTriggerScope, nodeUIOf, triggerKindOf, widgetOf } from '@/components/node/node-ui';

/** 最小画布节点：只带 id/type/data，其余字段渲染逻辑都读不到。 */
function node(type: string, id: string, data: Record<string, unknown> = {}): Node {
    return { id, type, position: { x: 0, y: 0 }, data } as unknown as Node;
}

function param(name: string, type: string, over: Partial<ParamInfo> = {}): ParamInfo {
    return { name, type, hasDefault: false, defaultText: '', ...over };
}

/** 带 @ui promote 声明的参数：扫描 JSON 里参数对象带 "promote": true
 *  （ParamInfo 基础契约里没有该字段，测试按扫描输出形态附加）。 */
function promoted(p: ParamInfo): ParamInfo {
    return { ...p, promote: true } as ParamInfo;
}

function fnDef(over: Partial<FunctionNode> = {}): FunctionNode {
    return {
        id: 'center/internal/nodelogic/constant.go#Constant',
        name: 'Constant',
        language: 'go',
        filePath: 'center/internal/nodelogic/constant.go',
        description: 'Constant：直接填值。',
        params: [],
        returnType: '',
        ...over,
    };
}

describe('widgetOf', () => {
    it('enum 声明优先于类型推断', () => {
        expect(widgetOf(param('mode', 'string', { enum: ['a', 'b'] }))).toBe('enum');
    });

    it('bool 类型（含容器泛型写法）走开关控件', () => {
        expect(widgetOf(param('on', 'bool'))).toBe('bool');
        expect(widgetOf(param('flags', 'map[string]bool'))).toBe('bool');
    });

    it('联合类型走并集控件', () => {
        expect(widgetOf(param('v', 'string|int'))).toBe('union');
    });

    it('json / map / struct 走 JSON 控件', () => {
        expect(widgetOf(param('v', 'json'))).toBe('json');
        expect(widgetOf(param('v', 'map[string]any'))).toBe('json');
        expect(widgetOf(param('v', 'struct{ a int }'))).toBe('json');
    });

    it('periodSeconds 只许纯数字输入，其余数值走数字控件', () => {
        expect(widgetOf(param('periodSeconds', 'int'))).toBe('digits');
        expect(widgetOf(param('maxLoops', 'int'))).toBe('number');
        expect(widgetOf(param('ratio', 'float64'))).toBe('number');
    });

    it('其余类型回落文本控件', () => {
        expect(widgetOf(param('title', 'string'))).toBe('text');
        expect(widgetOf(param('anything', 'any'))).toBe('text');
    });

    it('@ui widgets 声明优先于类型推导', () => {
        expect(widgetOf(param('seconds', 'int', { widget: 'digits' }))).toBe('digits');
        expect(widgetOf(param('ratio', 'float64', { widget: 'text' }))).toBe('text');
        expect(widgetOf(param('mode', 'string', { widget: 'enum', enum: ['a', 'b'] }))).toBe('enum');
    });

    it('widget 声明非法/缺失时回落推导与历史兜底', () => {
        expect(widgetOf(param('seconds', 'int', { widget: 'multiselect' }))).toBe('number');
        expect(widgetOf(param('periodSeconds', 'int'))).toBe('digits');
    });
});

describe('triggerKindOf', () => {
    const timerDef = fnDef({
        name: 'Trigger: Timer',
        role: 'trigger',
        triggerKind: 'timer',
        periodParam: 'periodSeconds',
    });

    it('函数节点与普通容器不是触发器', () => {
        expect(triggerKindOf(node('function', 'f1', { node: fnDef() }))).toBe('');
        expect(triggerKindOf(node('group', 'g1'))).toBe('');
        expect(triggerKindOf(node('foreach', 'loop-1', { loopKind: 'count' }))).toBe('');
        expect(triggerKindOf(undefined)).toBe('');
    });

    it('foreach 容器按扫描定义 role=trigger + triggerKind 识别（默认画布形态）', () => {
        expect(triggerKindOf(node('foreach', 'trigger-timer-1', { node: timerDef }))).toBe('timer');
    });

    it('触发器容器缺 triggerKind 时不认（避免误判成触发器卡片）', () => {
        const def = fnDef({ name: 'Trigger: Timer', role: 'trigger' });
        expect(triggerKindOf(node('foreach', 't1', { node: def }))).toBe('');
    });

    it('画布类型 trigger 直接携带 triggerKind，值会 trim', () => {
        expect(triggerKindOf(node('trigger', 't1', { triggerKind: ' event ' }))).toBe('event');
        expect(triggerKindOf(node('trigger', 't2'))).toBe('');
    });
});

describe('inTriggerScope', () => {
    const timerNode = node('foreach', 'trigger-timer-1', {
        node: fnDef({ name: 'Trigger: Timer', role: 'trigger', triggerKind: 'timer' }),
    });

    it('触发器容器本身永远算在触发器内', () => {
        expect(inTriggerScope([timerNode], timerNode)).toBe(true);
    });

    it('祖先链上有触发器容器（跨层级）即为在触发器内', () => {
        const group = node('group', 'g1', { parent: 'trigger-timer-1' });
        const inner = node('group', 'g2', { parent: 'g1' });
        const fn = node('function', 'f1', { parent: 'g2' });
        expect(inTriggerScope([timerNode, group, inner, fn], group)).toBe(true);
        expect(inTriggerScope([timerNode, group, inner, fn], fn)).toBe(true);
    });

    it('顶层节点与只挂在普通分组下的节点都不在触发器内', () => {
        const group = node('group', 'g1');
        const loose = node('function', 'f1');
        const inGroup = node('function', 'f2', { parent: 'g1' });
        expect(inTriggerScope([group, loose, inGroup], loose)).toBe(false);
        expect(inTriggerScope([group, loose, inGroup], inGroup)).toBe(false);
    });

    it('父链断链（父节点不在快照里）视为不在触发器内', () => {
        const orphan = node('function', 'f1', { parent: 'missing' });
        expect(inTriggerScope([orphan], orphan)).toBe(false);
    });

    it('父链成环不卡死，判定为不在触发器内', () => {
        const a = node('group', 'a', { parent: 'b' });
        const b = node('group', 'b', { parent: 'a' });
        expect(inTriggerScope([a, b], a)).toBe(false);
    });
});

describe('nodeUIOf', () => {
    it('函数节点从 data.node 快照推导契约，nickname 覆盖标题', () => {
        const def = fnDef({
            params: [
                param('valueType', 'string', { hasDefault: true, defaultText: 'auto', role: 'config' }),
                param('value', 'any', { role: 'in' }),
            ],
        });
        const ui = nodeUIOf(node('function', 'f1', { node: def, nickname: '  我的常量  ' }));

        expect(ui.kind).toBe('function');
        expect(ui.title).toBe('我的常量');
        expect(ui.defaultTitle).toBe('Constant');
        expect(ui.openable).toBe(false);
        expect(ui.inputs.map((p) => p.name)).toEqual(['value']);
        expect(ui.configs.map((p) => p.name)).toEqual(['valueType']);
        expect(ui.inlineConfigs.map((p) => p.name)).toEqual(['valueType']);
        expect(ui.outputs).toEqual([{ handle: 'out', label: '常量值', type: '' }]);
        expect(ui.outputSectionLabel).toBe('输出');
    });

    it('nickname 为空串时标题回落默认名', () => {
        const ui = nodeUIOf(node('function', 'f1', { node: fnDef({ name: 'Constant' }), nickname: '' }));
        expect(ui.title).toBe('Constant');
    });

    it('用户追加的输入行按声明回流进 inputs/configs', () => {
        const extraParams = [param('extraIn', 'string'), param('extraCfg', 'int', { hasDefault: true, defaultText: '3' })];
        const ui = nodeUIOf(node('function', 'f1', { node: fnDef(), extraParams }));

        expect(ui.extraParams).toHaveLength(2);
        expect(ui.inputs.map((p) => p.name)).toEqual(['extraIn']);
        expect(ui.configs.map((p) => p.name)).toEqual(['extraCfg']);
        expect(ui.inlineConfigs.map((p) => p.name)).toEqual(['extraCfg']);
    });

    it('Condition：规则编辑器接管 rules，出参按 outs 渲染为分流', () => {
        const def = fnDef({
            name: 'Condition',
            params: [
                param('rules', 'json', { hasDefault: true, defaultText: '[]', role: 'config' }),
                param('field', 'any', { role: 'in' }),
            ],
            outs: [{ name: 'yes' }, { name: 'no' }],
        });
        const ui = nodeUIOf(node('function', 'cond-1', { node: def }));

        expect(ui.parts).toEqual(['condition-rules']);
        expect(ui.configs.map((p) => p.name)).toEqual(['rules']);
        expect(ui.inlineConfigs).toEqual([]);
        expect(ui.outputs.map((o) => o.handle)).toEqual(['out:yes', 'out:no']);
        expect(ui.outputSectionLabel).toBe('分流');
    });

    it('@ui parts 优先：区块/标题/接管参数按扫描数据，接管项退出通用配置区', () => {
        const def = fnDef({
            name: 'Condition',
            params: [
                param('data', 'map[string]any', { role: 'in' }),
                param('rules', 'string', { role: 'config' }),
            ],
            parts: [{ kind: 'condition-rules', title: '规则', params: ['rules'] }],
        });
        const ui = nodeUIOf(node('function', 'cond-2', { node: def }));

        expect(ui.parts).toEqual(['condition-rules']);
        expect(ui.partDecls).toEqual([{ kind: 'condition-rules', title: '规则', params: ['rules'] }]);
        expect(ui.inlineConfigs).toEqual([]);
        expect(ui.hiddenInputs).toEqual([]);
    });

    it('@ui widgets 贴到参数上：控件形态由扫描数据决定', () => {
        const def = fnDef({
            name: 'Trigger: Timer',
            params: [param('periodSeconds', 'int', { hasDefault: true, defaultText: '30', role: 'config' })],
            widgets: { periodSeconds: 'digits' },
        });
        const ui = nodeUIOf(node('function', 'timer-1', { node: def }));

        expect(widgetOf(ui.configs[0])).toBe('digits');
    });

    it('无 @ui parts/widgets 的旧快照回落按名表与类型推导', () => {
        const cond = fnDef({
            name: 'Condition',
            params: [param('rules', 'string', { role: 'config' })],
        });
        const condUI = nodeUIOf(node('function', 'cond-3', { node: cond }));
        expect(condUI.parts).toEqual(['condition-rules']);
        expect(condUI.inlineConfigs).toEqual([]);

        // 周期秒的历史按名兜底（旧快照没有 widgets 声明）。
        const timer = fnDef({
            name: 'Trigger: Timer',
            params: [param('periodSeconds', 'int', { hasDefault: true, defaultText: '30', role: 'config' })],
        });
        expect(widgetOf(nodeUIOf(node('function', 'timer-2', { node: timer })).configs[0])).toBe('digits');
    });

    it('Session Sheet：字段区接管全部配置与写入/新建输入口', () => {
        const def = fnDef({
            name: 'Session Sheet',
            params: [
                param('op', 'string', { hasDefault: true, defaultText: 'read', role: 'config' }),
                param('createValues', 'string', { role: 'in' }),
                param('writeValues', 'string', { role: 'in' }),
            ],
        });
        const ui = nodeUIOf(node('function', 'sheet-1', { node: def }));

        expect(ui.parts).toEqual(['sheet-filter', 'sheet-mode', 'sheet-read-fields', 'sheet-write', 'sheet-create']);
        expect(ui.configs.map((p) => p.name)).toEqual(['op']);
        expect(ui.inlineConfigs).toEqual([]);
        expect(ui.hiddenInputs).toEqual(['createValues', 'writeValues']);
    });

    it('触发器容器（foreach + role=trigger）按触发器卡片渲染', () => {
        const def = fnDef({
            name: 'Trigger: Timer',
            role: 'trigger',
            triggerKind: 'timer',
            periodParam: 'periodSeconds',
            params: [param('periodSeconds', 'int', { hasDefault: true, defaultText: '30', role: 'config' })],
        });
        const ui = nodeUIOf(node('foreach', 'trigger-timer-1', { node: def, values: { periodSeconds: '1' } }));

        expect(ui.kind).toBe('trigger');
        expect(ui.name).toBe('Trigger: Timer');
        expect(ui.title).toBe('Trigger: Timer');
        expect(ui.triggerKind).toBe('timer');
        expect(ui.periodParam).toBe('periodSeconds');
        expect(ui.role).toBe('trigger');
        expect(ui.openable).toBe(true);
        expect(ui.configs.map((p) => p.name)).toEqual(['periodSeconds']);
    });

    it('循环容器用固定参数声明，普通 Foreach 没有配置区', () => {
        const loopUI = nodeUIOf(node('foreach', 'loop-1', { loopKind: 'count' }));
        expect(loopUI.kind).toBe('foreach');
        expect(loopUI.defaultTitle).toBe('Loop');
        expect(loopUI.configs.map((p) => p.name)).toEqual(['maxLoops', 'breakCondition']);
        expect(loopUI.parts).toEqual(['loop-array-port', 'loop-break-port', 'loop-config']);

        const foreachUI = nodeUIOf(node('foreach', 'foreach-1'));
        expect(foreachUI.kind).toBe('foreach');
        expect(foreachUI.defaultTitle).toBe('Foreach');
        expect(foreachUI.configs).toEqual([]);
        expect(foreachUI.parts).toEqual(['foreach-array-port']);
    });

    it('分组容器支持标题与锁定，端口节点单独成类', () => {
        const groupUI = nodeUIOf(node('group', 'g1', { title: '重查循环', locked: true }));
        expect(groupUI.kind).toBe('group');
        expect(groupUI.defaultTitle).toBe('重查循环');
        expect(groupUI.locked).toBe(true);

        expect(nodeUIOf(node('group-input', 'port-1')).kind).toBe('port');
    });
});

describe('derivedParamsOf', () => {
    it('只列 promoted 参数：未声明的配置参数一个都不上浮', () => {
        const child = node('function', 'child-1', {
            node: fnDef({
                name: 'Child Check',
                params: [
                    promoted(param('states', 'string', { hasDefault: true, defaultText: 'active;waiting', role: 'config' })),
                    param('field', 'string', { hasDefault: true, defaultText: 'State', role: 'config' }),
                ],
            }),
            values: { states: 'stopped' },
            nickname: '检查子会话',
        });
        const plain = node('function', 'plain-1', {
            node: fnDef({ name: 'Constant', params: [param('value', 'string', { role: 'config' })] }),
        });
        const container = node('group', 'g1', { children: ['child-1', 'plain-1'] });

        const rows = derivedParamsOf([child, plain, container], container);
        expect(rows).toHaveLength(1);
        expect(rows[0].memberId).toBe('child-1');
        expect(rows[0].memberLabel).toBe('检查子会话');
        expect(rows[0].memberName).toBe('Child Check');
        expect(rows[0].param.name).toBe('states');
        expect(rows[0].value).toBe('stopped');
    });

    it('promote 只影响父级面板：成员卡片自己的配置区照常渲染', () => {
        const child = node('function', 'child-1', {
            node: fnDef({
                name: 'Child Check',
                params: [
                    promoted(param('states', 'string', { role: 'config' })),
                    param('field', 'string', { role: 'config' }),
                ],
            }),
        });
        const ui = nodeUIOf(child);
        expect(ui.configs.map((p) => p.name)).toEqual(['states', 'field']);
        expect(ui.inlineConfigs.map((p) => p.name)).toEqual(['states', 'field']);
    });

    it('没有 promoted 参数时返回空数组（区块不渲染）', () => {
        const plain = node('function', 'plain-1', {
            node: fnDef({ name: 'Constant', params: [param('value', 'string', { role: 'config' })] }),
        });
        const container = node('group', 'g1', { children: ['plain-1'] });
        expect(derivedParamsOf([plain, container], container)).toEqual([]);
    });

    it('只上浮一层：孙节点的 promoted 参数不出现在祖父面板', () => {
        const inner = node('function', 'f1', {
            node: fnDef({ params: [promoted(param('states', 'string', { role: 'config' }))] }),
        });
        const mid = node('group', 'g2', { children: ['f1'] });
        const outer = node('group', 'g1', { children: ['g2'] });

        expect(derivedParamsOf([inner, mid, outer], outer)).toEqual([]);
        expect(derivedParamsOf([inner, mid, outer], mid).map((r) => r.param.name)).toEqual(['states']);
    });
});
