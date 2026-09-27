// 条件判断的规则模型与编辑弹窗。
// 序列化格式（存储为字符串值）：JSON 数组
//   [{name, match: "all"|"any", conds: [{field, op, value}]}]
// 规则按序匹配、首条命中即走同名出口；match = 全部满足 / 任意满足。
// 条件值留空（且操作符需要比较值时）→ 卡片上该条件行左边出现外接输入口
// （口名 value:<规则序号>:<条件序号>，0 起，与卡片 / 引擎一一对应）。

import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogFooter,
} from '@/components/ui/dialog';

// 运算符清单（与后端 nodelogic/condition.go 的 knownOps 一致；为空/非空
// 不需要比较值）。
const OPERATORS: { value: string; label: string }[] = [
    { value: '=', label: '等于 =' },
    { value: '!=', label: '不等于 ≠' },
    { value: '>=', label: '大于等于 ≥' },
    { value: '<=', label: '小于等于 ≤' },
    { value: '>', label: '大于 >' },
    { value: '<', label: '小于 <' },
    { value: 'contains', label: '包含' },
    { value: 'notContains', label: '不包含' },
    { value: 'between', label: '介于(范围)' },
    { value: 'empty', label: '为空' },
    { value: 'notEmpty', label: '非空' },
];

export interface CondItem {
    field: string;
    op: string;
    value: string;
}

export interface CondRule {
    name: string;
    match: 'all' | 'any';
    conds: CondItem[];
}

/** 卡片上的编号：① ② … ⑩，超过十个用 (11)。 */
const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩';
export function condIndexLabel(i: number): string {
    return i < CIRCLED.length ? CIRCLED[i] : `(${i + 1})`;
}

/** 卡片上的操作符显示：>= → ≥、!= → ≠ 等（其余原样）。 */
const OP_LABELS: Record<string, string> = { '>=': '≥', '<=': '≤', '!=': '≠' };
export function condOpLabel(op: string): string {
    return OP_LABELS[op] ?? op;
}

/** 该条件是否用外接输入口：操作符需要比较值、但值留空。 */
export function condUsesExternal(c: CondItem): boolean {
    return c.op !== 'empty' && c.op !== 'notEmpty' && !c.value.trim();
}

/** 外接输入口的 handle id（与后端 runner.go 的口名一致）。 */
export function condHandle(ruleIdx: number, condIdx: number): string {
    return `in:value:${ruleIdx}:${condIdx}`;
}

export function parseCondRules(value: string | undefined): CondRule[] {
    if (!value || !value.trim()) return [];
    let arr: unknown;
    try {
        arr = JSON.parse(value);
    } catch {
        return [];
    }
    if (!Array.isArray(arr)) return [];
    return arr.map((raw) => {
        const r = (raw ?? {}) as Partial<CondRule> & { field?: string; op?: string; value?: string };
        const match: 'all' | 'any' = r.match === 'any' ? 'any' : 'all';
        if (Array.isArray(r.conds)) {
            return {
                name: r.name ?? '',
                match,
                conds: r.conds.map((c) => ({ field: c?.field ?? '', op: c?.op || '=', value: c?.value ?? '' })),
            };
        }
        // 兼容旧的扁平格式（一条规则一个条件）。
        return {
            name: r.name ?? '',
            match: 'all',
            conds: [{ field: r.field ?? '', op: r.op || '=', value: r.value ?? '' }],
        };
    });
}

export function serializeCondRules(rules: CondRule[]): string {
    return JSON.stringify(
        rules
            .filter((r) => r.name.trim())
            .map((r) => ({
                name: r.name,
                match: r.match === 'any' ? 'any' : 'all',
                conds: r.conds.map((c) => ({ field: c.field, op: c.op, value: c.value })),
            })),
    );
}

/** 出口名列表（每条规则一个出口）；未配置 → undefined。 */
export function condRuleNames(value: string | undefined): string[] | undefined {
    const names = parseCondRules(value)
        .map((r) => r.name.trim())
        .filter(Boolean);
    return names.length > 0 ? names : undefined;
}

/** 当前配置下所有有效的外接输入口 handle（用于清理失效的连线）。 */
export function condExternalHandles(value: string | undefined): Set<string> {
    const set = new Set<string>();
    parseCondRules(value).forEach((r, i) => {
        r.conds.forEach((c, j) => {
            if (condUsesExternal(c)) set.add(condHandle(i, j));
        });
    });
    return set;
}

function cloneRule(r: CondRule): CondRule {
    return { name: r.name, match: r.match, conds: r.conds.map((c) => ({ ...c })) };
}

/** 单条规则的编辑弹窗（点卡片上的规则方块打开）。挂载即打开，关闭时卸载。 */
export function CondRuleDialog({
    rule,
    onClose,
    onSave,
}: {
    rule: CondRule;
    onClose: () => void;
    onSave: (r: CondRule) => void;
}) {
    const [draft, setDraft] = useState<CondRule>(() => cloneRule(rule));
    const updateCond = (i: number, patch: Partial<CondItem>) =>
        setDraft((d) => ({ ...d, conds: d.conds.map((c, j) => (j === i ? { ...c, ...patch } : c)) }));
    const addCond = () => setDraft((d) => ({ ...d, conds: [...d.conds, { field: '', op: '=', value: '' }] }));
    const removeCond = (i: number) => setDraft((d) => ({ ...d, conds: d.conds.filter((_, j) => j !== i) }));

    return (
        <Dialog open onOpenChange={(o) => !o && onClose()}>
            <DialogContent className="max-w-2xl!">
                <DialogHeader>
                    <DialogTitle>编辑「{rule.name || '规则'}」</DialogTitle>
                    <div className="text-[11px] text-muted-foreground">
                        一个规则可写多个条件；多条条件怎么组合，在「条件」右侧选（全部满足 / 任意满足）。条件值留空时，卡片上这一行左边出现外接输入口，值的位置显示「外接输入」。
                    </div>
                </DialogHeader>
                <div className="py-1">
                    <label className="mb-1 block text-[10px] text-muted-foreground">规则名（= 右侧出口名）</label>
                    <Input
                        className="h-8 text-xs"
                        placeholder="规则名（出口名，如 安静达标）"
                        value={draft.name}
                        onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                    />
                    <div className="mt-3 flex items-center gap-2">
                        <span className="text-[10px] text-muted-foreground">条件（按顺序编号 ① ②）</span>
                        <select
                            value={draft.match}
                            onChange={(e) => setDraft((d) => ({ ...d, match: e.target.value === 'any' ? 'any' : 'all' }))}
                            className="ml-auto h-7 rounded border border-input bg-background px-1 text-xs outline-none nodrag"
                        >
                            <option value="all">全部满足</option>
                            <option value="any">任意满足</option>
                        </select>
                    </div>
                    <div className="mt-2 flex flex-col gap-2">
                        {draft.conds.length === 0 && (
                            <div className="rounded border border-dashed border-border px-2 py-1.5 text-[10px] text-muted-foreground/60">
                                还没有条件，点下面的「＋ 添加条件」
                            </div>
                        )}
                        {draft.conds.map((c, i) => {
                            const needsValue = c.op !== 'empty' && c.op !== 'notEmpty';
                            return (
                                <div key={i} className="flex flex-col gap-1 rounded border border-border p-2">
                                    <div className="flex items-center gap-2">
                                        <span className="w-6 shrink-0 text-center font-mono text-[10px] text-muted-foreground">
                                            {condIndexLabel(i)}
                                        </span>
                                        <Input
                                            className="h-8 min-w-0 flex-1 text-xs"
                                            placeholder="字段（上游数据的 key，如 State）"
                                            value={c.field}
                                            onChange={(e) => updateCond(i, { field: e.target.value })}
                                        />
                                        <select
                                            value={c.op}
                                            onChange={(e) => updateCond(i, { op: e.target.value })}
                                            className="h-8 w-28 shrink-0 rounded border border-input bg-background px-1 text-xs outline-none nodrag"
                                        >
                                            {OPERATORS.map((op) => (
                                                <option key={op.value} value={op.value}>
                                                    {op.label}
                                                </option>
                                            ))}
                                        </select>
                                        <Input
                                            className="h-8 min-w-0 flex-1 text-xs"
                                            placeholder={needsValue ? '值（留空 = 用这一行左边的外接输入口）' : '（不需要值）'}
                                            value={c.value}
                                            disabled={!needsValue}
                                            onChange={(e) => updateCond(i, { value: e.target.value })}
                                        />
                                        <button
                                            type="button"
                                            onClick={() => removeCond(i)}
                                            className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                                            aria-label="删除条件"
                                        >
                                            <Trash2 className="size-4" />
                                        </button>
                                    </div>
                                    {condUsesExternal(c) && (
                                        <div className="pl-8 text-[10px] text-sky-600/80">
                                            值为空 → 保存后卡片上这一行左边出现外接输入口，值的位置显示「外接输入」
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                    <Button type="button" variant="outline" size="sm" onClick={addCond} className="mt-2 w-fit">
                        <Plus className="size-4" /> 添加条件
                    </Button>
                </div>
                <DialogFooter>
                    <Button type="button" variant="ghost" size="sm" onClick={onClose}>
                        取消
                    </Button>
                    <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                            onSave(draft);
                            onClose();
                        }}
                    >
                        保存
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
