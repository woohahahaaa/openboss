// 分路编辑弹窗：条件分流的「分路」config 用专用 UI 编辑。
// 每条规则 = 原始字段名（可多个，; 分隔）→ 显示名（输出 handle 名）。
// 序列化格式：原始值;原始值=显示名|原始值=显示名（无 = 时原始值即显示名）。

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

interface RouteRule {
    rawValues: string;
    displayName: string;
}

function parseRoutes(raw: string): RouteRule[] {
    if (!raw) return [];
    return raw.split('|').map((part) => {
        const idx = part.indexOf('=');
        if (idx >= 0) {
            return {
                rawValues: part.slice(0, idx).trim(),
                displayName: part.slice(idx + 1).trim(),
            };
        }
        const name = part.trim();
        return { rawValues: name, displayName: name };
    }).filter((r) => r.displayName);
}

function serialize(routes: RouteRule[]): string {
    return routes.map((r) => {
        const rv = r.rawValues.trim();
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

    const addRow = () => setRoutes([...routes, { rawValues: '', displayName: '' }]);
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
            <DialogContent className="max-w-lg">
                <DialogHeader>
                    <DialogTitle>编辑分路</DialogTitle>
                </DialogHeader>
                <div className="flex flex-col gap-2 py-2">
                    {routes.map((r, i) => (
                        <div key={i} className="flex items-center gap-2">
                            <Input
                                className="h-8 flex-1 text-xs"
                                placeholder="原始字段名（多个用 ; 分隔）"
                                value={r.rawValues}
                                onChange={(e) => updateRow(i, 'rawValues', e.target.value)}
                            />
                            <span className="shrink-0 text-muted-foreground">→</span>
                            <Input
                                className="h-8 w-32 text-xs"
                                placeholder="显示名"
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
