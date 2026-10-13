// 添加节点菜单（hapiy 转发拓扑同款交互）：
// 全屏透明遮罩点击关闭；菜单 fixed 定位——corner 模式锚在 ＋ 按钮旁，
// cursor 模式锚在光标处；列表按扫描文件分组，底部「载入默认图」。
// 进入编组后：顶部出现「输入端口 / 输出端口」两项（方案 C），
// 在组内手动添加端口节点，外部组卡片自动投影出对应 slot。

import type { FunctionNode } from '@/lib/topologyTypes';

function AddNodeMenu({
    addMenu,
    onClose,
    grouped,
    scanning,
    onAdd,
    onAddForeach,
    onAddLoop,
    triggers,
    onAddTrigger,
    onDefault,
    onAddPort,
    hasDefault,
    inGroup,
}: {
    addMenu: { mode: 'corner' | 'cursor'; x: number; y: number; right?: number; bottom?: number };
    onClose: () => void;
    grouped: [string, FunctionNode[]][];
    scanning: boolean;
    onAdd: (n: FunctionNode) => void;
    onAddForeach: () => void;
    onAddLoop: () => void;
    /** 扫描出的触发器容器类型（role=trigger）：固定置顶分组展示。 */
    triggers: FunctionNode[];
    onAddTrigger: (n: FunctionNode) => void;
    onDefault: () => void;
    onAddPort: (dir: 'in' | 'out') => void;
    hasDefault: boolean;
    inGroup: boolean;
}) {
    const positionStyle =
        addMenu.mode === 'corner'
            ? { right: addMenu.right ?? 12, bottom: addMenu.bottom ?? 12 }
            : { left: addMenu.x, top: addMenu.y };
    const total = grouped.reduce((acc, [, nodes]) => acc + nodes.length, 0);
    return (
        <>
            <div
                className="fixed inset-0 z-40 bg-transparent"
                onMouseDown={(e) => {
                    if (e.button === 0) onClose();
                }}
                onContextMenu={(e) => {
                    e.preventDefault();
                    onClose();
                }}
                aria-hidden="true"
            />
            <div
                className="fixed z-50 flex max-h-[70vh] w-64 flex-col overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-lg"
                style={positionStyle}
                role="menu"
            >
                <div className="border-b border-border px-3 py-2 text-xs text-muted-foreground">
                    {scanning ? '自动扫描中…' : total > 0 ? `扫描到 ${total} 个节点` : '未解析出函数'}
                </div>
                {/* 触发器容器：固定置顶的特殊分组（像编组端口一样特殊处理）。
                    类型来自扫描结果（role=trigger），点它创建 type:"trigger" 的
                    容器卡片（Timer / Eye Event）。 */}
                {triggers.length > 0 && (
                    <div className="border-b border-border p-1.5">
                        <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                            触发器（工作流的根 · 固定置顶）
                        </div>
                        <div className="flex flex-col gap-1">
                            {triggers.map((t) => (
                                <button
                                    key={t.id}
                                    type="button"
                                    onClick={() => {
                                        onAddTrigger(t);
                                        onClose();
                                    }}
                                    className="flex min-h-8 w-full items-center gap-2 rounded-sm border border-solid border-border bg-card px-2 text-sm transition-colors hover:bg-muted"
                                    title={t.description}
                                >
                                    <span className="font-mono text-xs text-foreground/80">{t.name}</span>
                                    <span className="ml-auto shrink-0 rounded bg-muted px-1 py-px font-mono text-[9px] text-muted-foreground">
                                        {t.triggerKind === 'timer' ? '周期' : '事件'}
                                    </span>
                                </button>
                            ))}
                        </div>
                    </div>
                )}
                {inGroup && (
                    <div className="border-b border-border p-1.5">
                        <div className="px-2 py-1 text-[10px] text-muted-foreground">编组端口（外部自动生成 slot）</div>
                        <div className="flex gap-1">
                            <button
                                type="button"
                                onClick={() => {
                                    onAddPort('in');
                                    onClose();
                                }}
                                className="flex min-h-8 flex-1 items-center justify-center rounded-sm border border-dashed border-muted-foreground/40 px-2 text-sm transition-colors hover:bg-primary/10"
                                title="组内添加输入端口节点"
                            >
                                输入端口
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    onAddPort('out');
                                    onClose();
                                }}
                                className="flex min-h-8 flex-1 items-center justify-center rounded-sm border border-dashed border-muted-foreground/40 px-2 text-sm transition-colors hover:bg-primary/10"
                                title="组内添加输出端口节点"
                            >
                                输出端口
                            </button>
                        </div>
                    </div>
                )}
                <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                    {scanning ? (
                        <div className="px-2 py-6 text-center text-sm text-muted-foreground">扫描中…</div>
                    ) : total === 0 ? (
                        <div className="px-2 py-6 text-center text-xs text-muted-foreground leading-relaxed">
                            未在 center/internal/nodelogic 解析出函数
                        </div>
                    ) : (
                        grouped.map(([file, nodes]) => (
                            <div key={file} className="mb-1">
                                {nodes.map((n) => (
                                    <button
                                        key={n.id}
                                        type="button"
                                        onClick={() => {
                                            // foreach / loop 容器按普通节点展示；伪 id 走容器创建。
                                            if (n.id === '__foreach__') onAddForeach();
                                            else if (n.id === '__loop__') onAddLoop();
                                            else onAdd(n);
                                            onClose();
                                        }}
                                        className="flex min-h-8 w-full items-center rounded-sm px-2 text-sm transition-colors hover:bg-muted"
                                        title={n.description}
                                    >
                                        <span className="font-mono text-xs">{n.name}</span>
                                    </button>
                                ))}
                            </div>
                        ))
                    )}
                </div>
                {hasDefault && (
                    <button
                        type="button"
                        onClick={() => {
                            onDefault();
                            onClose();
                        }}
                        className="flex min-h-8 w-full items-center border-t border-border px-3 py-1.5 text-sm transition-colors hover:bg-muted"
                        title="按设计图摆位并连好默认线"
                    >
                        载入默认图
                    </button>
                )}
            </div>
        </>
    );
}

export { AddNodeMenu };