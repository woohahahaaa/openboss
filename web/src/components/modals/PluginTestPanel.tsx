import { useCallback, useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/Button';
import { openExternalPage } from '@/lib/externalPage';
import {
    createPluginTestRecord,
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

/** Status cell text. "测试完成" carries the normal/abnormal tallies. */
function statusLabel(rec: PluginTestRecord): { text: string; counts: string } {
    if (rec.status !== 'done') return { text: '测试中', counts: '' };
    const ok = rec.items.filter((i) => i.result === 'ok').length;
    const fail = rec.items.filter((i) => i.result === 'fail').length;
    return { text: '测试完成', counts: `正常 ${ok} / 异常 ${fail}` };
}

/**
 * 功能测试记录 list: one manual bookkeeping row per feature-test entry.
 * 添加一条记录 creates a draft and opens its detail window; clicking a row
 * reopens that window; the delete button asks for confirmation first.
 */
export function PluginTestPanel() {
    const { push } = useNotifications();
    const [records, setRecords] = useState<PluginTestRecord[] | null>(null);
    const [busy, setBusy] = useState(false);

    const refresh = useCallback(async () => {
        setRecords(await listPluginTestRecords());
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    // A detail window lives in a separate browser window/tab; refresh when
    // this one regains focus so a save there shows up without a manual reload.
    useEffect(() => {
        const onFocus = () => void refresh();
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
    }, [refresh]);

    const addRecord = async () => {
        if (busy) return;
        setBusy(true);
        const rec = await createPluginTestRecord();
        setBusy(false);
        if (!rec) {
            push({ text: '新建测试记录失败', kind: 'error' });
            return;
        }
        await refresh();
        await openExternalPage(`/plugin-test?id=${encodeURIComponent(rec.id)}`);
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
                    disabled={busy}
                    onClick={() => void addRecord()}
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
                            const { text, counts } = statusLabel(rec);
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
                                        {counts && (
                                            <span className="wg-pt-status-counts"> · {counts}</span>
                                        )}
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
                                            <Trash2 size={14} />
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
