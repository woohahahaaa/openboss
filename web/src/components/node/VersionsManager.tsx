// 版本管理弹窗（参考 hapiy TopologyVersionsModal）：
// 把当前画布快照存为命名版本，可列出 / 预览统计 / 恢复（恢复前自动存档当前）/ 删除。
import { useState } from 'react';
import { History, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
    DialogFooter,
} from '@/components/ui/dialog';

import type { FlowApi, FlowVersion } from './flow-canvas';

interface Props {
    api: FlowApi;
}

function fmt(ts: number): string {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

export function VersionsManager({ api }: Props) {
    const [open, setOpen] = useState(false);
    const [list, setList] = useState<FlowVersion[]>([]);
    const [label, setLabel] = useState('');
    const [confirmRestore, setConfirmRestore] = useState<FlowVersion | null>(null);

    const refresh = async () => setList(await api.versions());

    const save = async () => {
        setList(await api.saveVersion(label));
        setLabel('');
    };

    const restore = async (v: FlowVersion) => {
        setConfirmRestore(null);
        await api.restoreVersion(v.id);
        setList(await api.versions());
        setOpen(false);
    };

    const remove = async (id: string) => {
        setList(await api.deleteVersion(id));
    };

    return (
        <Dialog open={open} onOpenChange={(o) => {
                setOpen(o);
                if (o) refresh();
            }}>
            <DialogTrigger asChild>
                <Button
                    variant="outline"
                    size="icon"
                    className="size-9 rounded-lg bg-card shadow-md"
                    title="版本管理（存档 / 恢复 / 删除）"
                    aria-label="版本管理"
                >
                    <History className="size-4" />
                </Button>
            </DialogTrigger>
            <DialogContent className="max-w-md">
                <DialogHeader>
                    <DialogTitle>版本管理</DialogTitle>
                </DialogHeader>
                <div className="flex flex-col gap-3 py-2">
                    <div className="flex items-center gap-2">
                        <Input
                            className="h-8 flex-1 text-xs"
                            placeholder="版本名称（如：v2 三入口结构）"
                            value={label}
                            onChange={(e) => setLabel(e.target.value)}
                        />
                        <Button variant="outline" size="sm" className="h-8 shrink-0 gap-1" onClick={save}>
                            <Plus className="size-3.5" />
                            存档
                        </Button>
                    </div>
                    <div className="flex max-h-72 flex-col gap-1.5 overflow-y-auto">
                        {list.length === 0 ? (
                            <div className="py-6 text-center text-xs text-muted-foreground">暂无历史版本</div>
                        ) : (
                            list.map((v) => (
                                <div
                                    key={v.id}
                                    className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-2.5 py-2"
                                >
                                    <div className="min-w-0 flex-1">
                                        <div className="truncate text-xs font-medium">{v.label}</div>
                                        <div className="truncate text-[10px] text-muted-foreground">
                                            {fmt(v.createdAt)} · 节点 {v.snapshot.nodes.length} · 连线 {v.snapshot.edges.length}
                                        </div>
                                    </div>
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        className="size-7"
                                        title="恢复此版本（恢复前自动存档当前）"
                                        onClick={() => setConfirmRestore(v)}
                                    >
                                        <RotateCcw className="size-3.5" />
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        className="size-7 hover:text-destructive"
                                        title="删除此版本"
                                        onClick={() => remove(v.id)}
                                    >
                                        <Trash2 className="size-3.5" />
                                    </Button>
                                </div>
                            ))
                        )}
                    </div>
                </div>
                <DialogFooter>
                    <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
                        关闭
                    </Button>
                </DialogFooter>
            </DialogContent>
            {/* 恢复确认弹窗：恢复前会先把当前画布存档为「恢复前」版本 */}
            <Dialog open={!!confirmRestore} onOpenChange={(o) => !o && setConfirmRestore(null)}>
                <DialogContent className="max-w-sm">
                    <DialogHeader>
                        <DialogTitle>恢复版本</DialogTitle>
                    </DialogHeader>
                    <p className="py-2 text-sm text-muted-foreground">
                        恢复前会自动把当前画布存档为「恢复前」版本（防止误覆盖）。确定恢复到「
                        {confirmRestore?.label}」吗？
                    </p>
                    <DialogFooter>
                        <Button variant="ghost" size="sm" onClick={() => setConfirmRestore(null)}>
                            取消
                        </Button>
                        <Button size="sm" onClick={() => confirmRestore && restore(confirmRestore)}>
                            恢复
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </Dialog>
    );
}
