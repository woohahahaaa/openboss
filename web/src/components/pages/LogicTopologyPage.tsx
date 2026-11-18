import { useEffect, useMemo, useRef, useState } from 'react';
import { Bug, Network } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FunctionFlow } from '@/components/node/flow-canvas';
import { useNotifications, type NotificationHistoryItem } from '@/lib/notifications';
import { openExternalPage } from '@/lib/externalPage';
import type { ScanResult } from '@/lib/topologyTypes';
import { cn } from '@/lib/utils';

/**
 * 逻辑拓扑（节点系统）。
 *
 * 打开页面后自动向后端请求 /api/topology/nodes：Center（Go）只扫描
 * center/internal/nodelogic 这个专用逻辑文件夹里的函数，解析成节点定义
 * 返回。扫描是节点系统的自动行为——不在浏览器里让用户选文件夹、选语言。
 *
 * 画布部分已组件化（components/node/）：React Flow 提供 pan/zoom/连线/拖拽
 * （hapiy 同款方案），本页只负责扫描请求与页面级信息展示。
 *
 * 节点引擎错误双显示：顶部横幅（active 系统通知）+ 右下角 toast（新增的
 * error 通知逐条弹出）。两者同源于 /api/notifications 的轮询。
 */

/** 右下角 toast 停留时长。 */
const TOAST_MS = 6000;
/** 同屏最多保留的 toast 条数（更早的先挤掉）。 */
const TOAST_MAX = 4;

export function LogicTopologyPage() {
    const [result, setResult] = useState<ScanResult | null>(null);
    const [scanning, setScanning] = useState(true);
    const [error, setError] = useState('');
    const { active, history, hydrated } = useNotifications();
    // 已见过的通知 id：null = 还没初始化（首次 history 到达时全量标记，
    // 不回放旧通知）；之后新增的 error 弹 toast。
    const seenRef = useRef<Set<string> | null>(null);
    const [toasts, setToasts] = useState<NotificationHistoryItem[]>([]);

    // 新增 error 通知 → 右下角 toast（自动消失）。等通知首次加载完成后再
    // 开始盯梢：页面刚打开时的历史存量不算「新到」，不回放。
    useEffect(() => {
        if (!hydrated) return;
        if (seenRef.current === null) {
            seenRef.current = new Set(history.map((h) => h.id));
            return;
        }
        const fresh = history.filter((h) => h.kind === 'error' && !seenRef.current!.has(h.id));
        if (fresh.length === 0) return;
        fresh.forEach((f) => seenRef.current!.add(f.id));
        setToasts((prev) => [...prev, ...fresh].slice(-TOAST_MAX));
        for (const f of fresh) {
            window.setTimeout(() => {
                setToasts((prev) => prev.filter((t) => t.id !== f.id));
            }, TOAST_MS);
        }
    }, [history, hydrated]);

    const scan = async () => {
        setScanning(true);
        setError('');
        // 扫描是 Center 本地读盘，正常毫秒级完成；10 秒没响应说明进程侧
        // 挂死（如文件系统 open() 卡在内核态），放弃并显示错误，不无限转圈。
        const ctrl = new AbortController();
        const timer = window.setTimeout(() => ctrl.abort(), 10_000);
        try {
            const res = await fetch('/api/topology/nodes', { cache: 'no-store', signal: ctrl.signal });
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                throw new Error(text || `扫描失败 (${res.status})`);
            }
            const data = (await res.json()) as ScanResult;
            setResult(data);
        } catch (e) {
            setResult(null);
            if (e instanceof DOMException && e.name === 'AbortError') {
                setError('扫描超时：Center 10 秒内未响应节点扫描，请重启 Center 后重试');
            } else {
                setError(e instanceof Error ? e.message : String(e));
            }
        } finally {
            window.clearTimeout(timer);
            setScanning(false);
        }
    };

    // 自动扫描：页面打开即请求后端。
    useEffect(() => {
        const t = window.setTimeout(() => void scan(), 0);
        return () => window.clearTimeout(t);
    }, []);

    const scanned = useMemo(() => result?.nodes ?? [], [result]);

    return (
        <div className="wg-lt flex h-screen flex-col bg-background text-foreground">
            <header className="wg-lt-head flex items-center gap-3 px-4 py-2 border-b border-border bg-card">
                <Network size={16} strokeWidth={1.6} aria-hidden="true" className="text-primary" />
                <div className="flex flex-col leading-tight">
                    <span className="text-sm font-semibold tracking-tight">逻辑拓扑</span>
                    <span className="text-xs text-muted-foreground">
                        节点系统 · 自动扫描 nodelogic 逻辑函数生成节点
                    </span>
                </div>
                {/* 标题栏右侧：扫描状态 + 节点 UI 调试入口（全库唯一入口，另开窗口）。 */}
                <div className="ml-auto flex items-center gap-2">
                    {scanning && (
                        <span className="text-xs text-muted-foreground">自动扫描中…</span>
                    )}
                    <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 w-7 p-0"
                        onClick={() => void openExternalPage('/ui-debug')}
                        title="节点 UI 调试（@ui layout / showIf / groups 即时预览）"
                        aria-label="节点 UI 调试"
                    >
                        <Bug size={15} />
                    </Button>
                </div>
            </header>
            {error && (
                <Alert variant="destructive" className="rounded-none border-x-0">
                    <AlertDescription>{error}</AlertDescription>
                </Alert>
            )}
            {/* 系统通知横幅（双显示之一；与右下角 toast 同源）：按 kind 上色——
                error 红、success 绿，别把成功提示也当错误渲染。 */}
            {active && (
                <div
                    role="alert"
                    className={cn(
                        'border-b px-4 py-1.5 text-xs',
                        active.kind === 'error'
                            ? 'border-destructive/30 bg-destructive/10 text-destructive'
                            : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600',
                    )}
                >
                    {active.text}
                </div>
            )}
            <div className="wg-lt-body relative flex min-h-0 flex-1">
                <FunctionFlow
                    scanned={scanned}
                    scanning={scanning || (!result && !error)}
                />
                {/* 右下角 toast 堆栈（错开画布工具条，bottom-16 起叠）。 */}
                {toasts.length > 0 && (
                    <div className="pointer-events-none absolute bottom-16 right-4 z-30 flex w-80 flex-col gap-2">
                        {toasts.map((t) => (
                            <div
                                key={t.id}
                                role="alert"
                                className={cn(
                                    'rounded-lg border px-3 py-2 text-xs shadow-md',
                                    t.kind === 'error'
                                        ? 'border-destructive/40 bg-destructive/10 text-destructive'
                                        : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-600',
                                )}
                            >
                                <span className="mr-1 font-mono">{t.time}</span>
                                {t.text}
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
