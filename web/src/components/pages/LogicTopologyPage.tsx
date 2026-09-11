import { useEffect, useMemo, useRef, useState } from 'react';
import { Network } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { FunctionFlow, type FlowApi } from '@/components/node/flow-canvas';
import type { ScanResult } from '@/lib/topologyTypes';

/**
 * 逻辑拓扑（节点系统）。
 *
 * 打开页面后自动向后端请求 /api/topology/nodes：Center（Go）只扫描
 * center/internal/nodelogic 这个专用逻辑文件夹里的函数，解析成节点定义
 * 返回。扫描是节点系统的自动行为——不在浏览器里让用户选文件夹、选语言。
 *
 * 画布部分已组件化（components/node/）：React Flow 提供 pan/zoom/连线/拖拽
 * （hapiy 同款方案），本页只负责扫描请求与页面级信息展示。
 */

export function LogicTopologyPage() {
    const [result, setResult] = useState<ScanResult | null>(null);
    const [scanning, setScanning] = useState(true);
    const [error, setError] = useState('');
    const flowApiRef = useRef<FlowApi | null>(null);

    const scan = async () => {
        setScanning(true);
        setError('');
        try {
            const res = await fetch('/api/topology/nodes', { cache: 'no-store' });
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                throw new Error(text || `扫描失败 (${res.status})`);
            }
            const data = (await res.json()) as ScanResult;
            setResult(data);
        } catch (e) {
            setResult(null);
            setError(e instanceof Error ? e.message : String(e));
        } finally {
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
                {scanning && (
                    <span className="ml-auto text-xs text-muted-foreground">自动扫描中…</span>
                )}
            </header>
            {error && (
                <Alert variant="destructive" className="rounded-none border-x-0">
                    <AlertDescription>{error}</AlertDescription>
                </Alert>
            )}
            <div className="wg-lt-body relative flex min-h-0 flex-1">
                <FunctionFlow
                    scanned={scanned}
                    scanning={scanning || (!result && !error)}
                    onFlowApi={(api) => {
                        flowApiRef.current = api;
                    }}
                />
            </div>
        </div>
    );
}
