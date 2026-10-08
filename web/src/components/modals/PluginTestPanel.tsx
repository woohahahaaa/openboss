import { useCallback, useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@/components/Button';
import { openExternalPage } from '@/lib/externalPage';
import {
    deletePluginTestRecord,
    listPluginTestRecords,
    type PluginTestRecord,
} from '@/lib/api';
import { useNotifications } from '@/lib/notifications';
import '@/components/pages/plugintest.css';

/** Full local date-time for the 测试时间 column; '' when never saved. */
function formatTestedAt(ms: number): string {
    if (!ms) return '';
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 状态 cell: phase label plus the live 功能正常 / 异常 / 未测试 tallies,
 *  shown on every row so the current per-item progress is always visible. */
function statusLabel(rec: PluginTestRecord): {
    text: string;
    ok: number;
    fail: number;
    untested: number;
} {
    return {
        text: rec.status === 'done' ? '测试完成' : '测试中',
        ok: rec.items.filter((i) => i.result === 'ok').length,
        fail: rec.items.filter((i) => i.result === 'fail').length,
        untested: rec.items.filter((i) => i.result === 'untested').length,
    };
}

/**
 * 功能测试记录 list: one manual bookkeeping row per feature-test entry.
 * 添加一条记录 creates a draft and opens its detail window; clicking a row
 * reopens that window; the delete button asks for confirmation first.
 */
export function PluginTestPanel() {
    const { push } = useNotifications();
    const [records, setRecords] = useState<PluginTestRecord[] | null>(null);

    const refresh = useCallback(async () => {
        setRecords(await listPluginTestRecords());
    }, []);

    useEffect(() => {
        let alive = true;
        void listPluginTestRecords().then((rows) => {
            if (alive) setRecords(rows);
        });
        return () => {
            alive = false;
        };
    }, []);

    // A detail window lives in a separate browser window/tab; refresh when
    // this one regains focus so a save there shows up without a manual reload.
    useEffect(() => {
        const onFocus = () => void refresh();
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
    }, [refresh]);

    // Open the window synchronously (before any await) so the browser popup
    // blocker still sees the click; the detail page creates the record itself
    // from its ?new=1 query.
    const addRecord = () => {
        void openExternalPage('/plugin-test?new=1');
    };

    const openRecord = (rec: PluginTestRecord) => {
        void openExternalPage(`/plugin-test?id=${encodeURIComponent(rec.id)}`);
    };

    const removeRecord = async (rec: PluginTestRecord) => {
        if (!window.confirm(`确定删除测试记录 ${rec.id}？此操作不可撤销。`)) return;
        const ok = await deletePluginTestRecord(rec.id);
        if (!ok) {
            push({ text: '删除测试记录失败', kind: 'error' });
            return;
        }
        await refresh();
    };

    return (
        <div className="wg-pt-panel">
            <div className="wg-pt-toolbar">
                <span className="wg-pt-toolbar-hint">记录功能测试结果，仅供人工查阅，不影响监控。</span>
                <Button
                    size="sm"
                    variant="primary"
                    icon={<Plus size={14} />}
                    onClick={addRecord}
                >
                    添加一条记录
                </Button>
            </div>

            {records === null ? (
                <div className="wg-empty">加载中…</div>
            ) : records.length === 0 ? (
                <div className="wg-empty">暂无记录</div>
            ) : (
                <table className="wg-pt-table">
                    <thead>
                        <tr>
                            <th>ID</th>
                            <th>Agent 软件</th>
                            <th>EYE 插件版本</th>
                            <th>Agent 版本</th>
                            <th>状态</th>
                            <th>测试时间</th>
                            <th aria-label="操作" />
                        </tr>
                    </thead>
                    <tbody>
                        {records.map((rec) => {
                            const { text, ok, fail, untested } = statusLabel(rec);
                            return (
                                <tr key={rec.id} onClick={() => openRecord(rec)}>
                                    <td className="wg-pt-mono">{rec.id}</td>
                                    <td>{rec.agent || <span className="wg-pt-dim">—</span>}</td>
                                    <td>{rec.eyeVersion || <span className="wg-pt-dim">—</span>}</td>
                                    <td>{rec.agentVersion || <span className="wg-pt-dim">—</span>}</td>
                                    <td>
                                        <span
                                            className={
                                                rec.status === 'done'
                                                    ? 'wg-pt-status-done'
                                                    : 'wg-pt-status-testing'
                                            }
                                        >
                                            {text}
                                        </span>
                                        <span className="wg-pt-status-counts">
                                            {' · '}功能正常 {ok} 项 · 异常 {fail} 项 · 未测试{' '}
                                            {untested} 项
                                        </span>
                                    </td>
                                    <td className="wg-pt-dim">{formatTestedAt(rec.testedAtMs) || '—'}</td>
                                    <td>
                                        <button
                                            type="button"
                                            className="wg-pt-del"
                                            title="删除"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                void removeRecord(rec);
                                            }}
                                        >
                                            删除
                                        </button>
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
        </div>
    );
}
