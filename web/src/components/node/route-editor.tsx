// 分路编辑弹窗：条件分流的「分路」config 用专用 UI 编辑。
// 每条规则 = 运算符 + 原始值（多个 ; 分隔）→ 显示名（输出 handle 名）。
// 序列化格式：<前缀>值;值=显示名|...（例：>=300=安静达标、包含消息=有新消息）。
// 无运算符 = 精确匹配（值即原始值，显示名可省略）。

import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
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

// 运算符清单（前缀与后端 nodelogic/condition.go 的 knownOps 一致）。
// value 为序列化前缀；'' = 精确匹配（无前缀）。
const OPERATORS: { value: string; label: string }[] = [
    { value: '', label: '精确匹配' },
    { value: '==', label: '等于 =' },
    { value: '!=', label: '不等于 ≠' },
    { value: '>=', label: '大于等于 ≥' },
    { value: '<=', label: '小于等于 ≤' },
    { value: '>', label: '大于 >' },
    { value: '<', label: '小于 <' },
    { value: '包含', label: '包含' },
    { value: '不包含', label: '不包含' },
    { value: '介于', label: '介于(范围)' },
];

interface RouteRule {
    operator: string;
    rawValues: string;
    displayName: string;
}

const OP_PREFIXES = ['<=', '>=', '==', '!=', '不包含', '包含', 'notcontains', 'contains', 'between', '介于', '=', '>', '<'];

// 从原始值串剥离运算符前缀（兼容手输的老格式 >=300=安静达标）。
function splitOperator(raw: string): { operator: string; rest: string } {
    const s = raw.trim();
    for (const op of OP_PREFIXES) {
        if (s.startsWith(op)) {
            return { operator: op === '=' ? '' : op, rest: s.slice(op.length).trim() };
        }
    }
    return { operator: '', rest: s };
}

function parseRoutes(raw: string): RouteRule[] {
    if (!raw) return [];
    return raw.split('|').map((part) => {
        const p = part.trim();
        const { operator, rest } = splitOperator(p);
        let rawValues = rest;
        let displayName = '';
        if (operator) {
            // 带运算符前缀：分隔 = 在 rest 里（如 >=300=安静达标）。
            const eq = rest.indexOf('=');
            if (eq >= 0) {
                rawValues = rest.slice(0, eq).trim();
                displayName = rest.slice(eq + 1).trim();
            }
        } else {
            // 无前缀：第一个 = 即分隔符。
            const eq = p.indexOf('=');
            if (eq >= 0) {
                rawValues = p.slice(0, eq).trim();
                displayName = p.slice(eq + 1).trim();
            }
        }
        if (!displayName) displayName = rawValues || p;
        return { operator, rawValues, displayName };
    }).filter((r) => r.displayName);
}

function serialize(routes: RouteRule[]): string {
    return routes.map((r) => {
        const rv = (r.operator || '') + r.rawValues.trim();
        const dn = r.displayName.trim();
        if (rv === dn || !rv) return dn;
        return `${rv}=${dn}`;
    }).join('|');
}

export function RouteEditor({ value, onChange }: { value: string; onChange: (v: string) => void }) {
    const [open, setOpen] = useState(false);
    const [routes, setRoutes] = useState<RouteRule[]>([]);

    const openEditor = () => {
        setRoutes(parseRoutes(value));
        setOpen(true);
    };

    const save = () => {
        onChange(serialize(routes));
        setOpen(false);
    };

    const addRow = () => setRoutes([...routes, { operator: '', rawValues: '', displayName: '' }]);
    const removeRow = (i: number) => setRoutes(routes.filter((_, idx) => idx !== i));
    const updateRow = (i: number, field: keyof RouteRule, v: string) =>
        setRoutes(routes.map((r, idx) => (idx === i ? { ...r, [field]: v } : r)));

    const summary = parseRoutes(value).map((r) => r.displayName).join(';') || '(空)';

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
                <button
                    type="button"
                    onClick={openEditor}
                    className="h-6 w-full rounded border border-input bg-transparent px-1 text-left text-[11px] text-muted-foreground nodrag truncate hover:bg-muted/50"
                >
                    {summary}
                </button>
            </DialogTrigger>
            <DialogContent className="max-w-3xl!">
                <DialogHeader>
                    <DialogTitle>编辑分路</DialogTitle>
                    <div className="text-[11px] text-muted-foreground">
                        值顺序：字段值 → 运算符 → 显示名；多值用 ; 分隔
                    </div>
                </DialogHeader>
                <div className="flex flex-col gap-2 py-2">
                    {routes.map((r, i) => (
                        <div key={i} className="flex items-center gap-2">
                            <Input
                                className="h-8 w-36 shrink-0 text-xs"
                                placeholder="字段值"
                                value={r.rawValues}
                                onChange={(e) => updateRow(i, 'rawValues', e.target.value)}
                            />
                            <select
                                value={r.operator}
                                onChange={(e) => updateRow(i, 'operator', e.target.value)}
                                className="h-8 w-24 shrink-0 appearance-none rounded border border-input bg-background pl-2 pr-6 text-xs nodrag"
                                style={{
                                    backgroundImage:
                                        "url(\"data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23666' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")",
                                    backgroundRepeat: 'no-repeat',
                                    backgroundPosition: 'right 6px center',
                                }}
                            >
                                {OPERATORS.map((op) => (
                                    <option key={op.value || '_eq'} value={op.value}>
                                        {op.label}
                                    </option>
                                ))}
                            </select>
                            <span className="shrink-0 text-muted-foreground">→</span>
                            <Input
                                className="h-8 flex-1 text-xs"
                                placeholder="显示名（结果）"
                                value={r.displayName}
                                onChange={(e) => updateRow(i, 'displayName', e.target.value)}
                            />
                            <button
                                type="button"
                                onClick={() => removeRow(i)}
                                className="shrink-0 rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                            >
                                <Trash2 className="size-4" />
                            </button>
                        </div>
                    ))}
                    <Button type="button" variant="outline" size="sm" onClick={addRow} className="mt-1 w-fit">
                        <Plus className="size-4" /> 添加分路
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
