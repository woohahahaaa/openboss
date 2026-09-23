// 条件判断的「规则」编辑器：每行一条可点击的条件（显示规则名），点开弹窗
// 编辑 —— 第一行规则名，第二行 输入字段/操作符/比较值 三个 input。
// 比较值可输入可留空：留空时该条件判断节点左侧出现「比较值」输入槽，支持
// 连入常量节点（输入框 placeholder 与下方 hint 提示）。
// 序列化格式（存储为字符串值）：JSON 数组 [{name,field,op,value}]。

import { useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
    DialogFooter,
    DialogClose,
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
    { value: '包含', label: '包含' },
    { value: '不包含', label: '不包含' },
    { value: '介于', label: '介于(范围)' },
    { value: '为空', label: '为空' },
    { value: '非空', label: '非空' },
];

interface CondRule {
    name: string;
    field: string;
    op: string;
    value: string;
}

export function parseCondRules(value: string | undefined): CondRule[] {
    if (!value || !value.trim()) return [];
    try {
        const arr = JSON.parse(value) as CondRule[];
        return Array.isArray(arr) ? arr : [];
    } catch {
        return [];
    }
}

function serializeRules(rules: CondRule[]): string {
    return JSON.stringify(rules.filter((r) => r.name.trim()));
}

// 比较值是否留空（留空 = 用左侧接入的常量节点值；为空/非空 操作符除外）。
export function ruleUsesBoundValue(r: CondRule): boolean {
    return r.op !== '为空' && r.op !== '非空' && !r.value.trim();
}

export function RuleEditor({ value, onChange }: { value: string; onChange: (v: string) => void }) {
    const [open, setOpen] = useState(false);
    const [rules, setRules] = useState<CondRule[]>([]);

    const openEditor = () => {
        setRules(parseCondRules(value));
        setOpen(true);
    };

    const save = () => {
        onChange(serializeRules(rules));
        setOpen(false);
    };

    const addRow = () => setRules([...rules, { name: '', field: '', op: '=', value: '' }]);
    const removeRow = (i: number) => setRules(rules.filter((_, idx) => idx !== i));
    const updateRow = (i: number, field: keyof CondRule, v: string) =>
        setRules(rules.map((r, idx) => (idx === i ? { ...r, [field]: v } : r)));

    const ruleNames = parseCondRules(value).map((r) => r.name).filter(Boolean);

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
                <button
                    type="button"
                    onClick={openEditor}
                    className="min-h-6 w-full rounded border border-input bg-transparent px-1 py-0.5 text-left text-[11px] text-muted-foreground nodrag truncate hover:bg-muted/50"
                    title="点击编辑条件规则"
                >
                    {ruleNames.length > 0 ? ruleNames.join(' / ') : '(未配置规则)'}
                </button>
            </DialogTrigger>
            <DialogContent className="max-w-3xl!">
                <DialogHeader>
                    <DialogTitle>编辑条件规则</DialogTitle>
                    <div className="text-[11px] text-muted-foreground">
                        每行一条规则，按序匹配、首条命中即走对应出口；比较值留空时用节点左侧
                        「比较值」槽接入的常量节点值。
                    </div>
                </DialogHeader>
                <div className="flex flex-col gap-2 py-2">
                    {rules.map((r, i) => (
                        <div key={i} className="flex flex-col gap-1 rounded border border-border p-2">
                            <div className="flex items-center gap-2">
                                <span className="w-12 shrink-0 text-[10px] text-muted-foreground">规则名</span>
                                <Input
                                    className="h-8 flex-1 text-xs"
                                    placeholder="规则名（出口名，如 安静达标）"
                                    value={r.name}
                                    onChange={(e) => updateRow(i, 'name', e.target.value)}
                                />
                                <button
                                    type="button"
                                    onClick={() => removeRow(i)}
                                    className="shrink-0 rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                                >
                                    <Trash2 className="size-4" />
                                </button>
                            </div>
                            <div className="flex items-center gap-2">
                                <Input
                                    className="h-8 w-40 shrink-0 text-xs"
                                    placeholder="输入字段名称（如 State）"
                                    value={r.field}
                                    onChange={(e) => updateRow(i, 'field', e.target.value)}
                                />
                                <select
                                    value={r.op}
                                    onChange={(e) => updateRow(i, 'op', e.target.value)}
                                    className="h-8 w-28 shrink-0 appearance-none rounded border border-input bg-background pl-2 pr-6 text-xs nodrag"
                                    style={{
                                        backgroundImage:
                                            "url(\"data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23666' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")",
                                        backgroundRepeat: 'no-repeat',
                                        backgroundPosition: 'right 6px center',
                                    }}
                                >
                                    {OPERATORS.map((op) => (
                                        <option key={op.value} value={op.value}>
                                            {op.label}
                                        </option>
                                    ))}
                                </select>
                                <Input
                                    className="h-8 flex-1 text-xs"
                                    placeholder="比较值（留空=接入常量节点）"
                                    value={r.value}
                                    onChange={(e) => updateRow(i, 'value', e.target.value)}
                                />
                            </div>
                            {ruleUsesBoundValue(r) && (
                                <div className="text-[10px] text-muted-foreground/70">
                                    比较值留空：将使用节点左侧「比较值」槽连入的常量节点值；多候选用 ; 分隔
                                </div>
                            )}
                        </div>
                    ))}
                    <Button type="button" variant="outline" size="sm" onClick={addRow} className="mt-1 w-fit">
                        <Plus className="size-4" /> 添加规则
                    </Button>
                </div>
                <DialogFooter>
                    <DialogClose asChild>
                        <Button type="button" variant="ghost" size="sm">取消</Button>
                    </DialogClose>
                    <Button type="button" size="sm" onClick={save}>保存</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
