import { useEffect, useState } from 'react';
import { ModalOverlay } from '@/components/ModalOverlay';
import type { CentralState } from '@/lib/types';
import { fetchConfig, saveConfig, restartCentral, type ConfigField } from '@/lib/api';
import { useNotifications } from '@/lib/notifications';

/** Fields the UI shows in MINUTES; Central still persists in seconds. */
const MINUTE_FIELDS: Record<string, { label: string; help: string }> = {
    quietDefaultSec: {
        label: '默认静默阈值（分钟）',
        help: '会话无活动超过该分钟数后即视为静默，可被计入提醒与失败统计',
    },
};

const SECONDS_PER_MINUTE = 60;

function displayField(f: ConfigField): ConfigField {
    const override = MINUTE_FIELDS[f.key];
    if (!override) return f;
    return { ...f, label: override.label, help: override.help };
}

function displayValue(f: ConfigField, seconds: number): number {
    return MINUTE_FIELDS[f.key] ? Math.round(seconds / SECONDS_PER_MINUTE) : seconds;
}

function wireValue(f: ConfigField, displayed: number): number {
    return MINUTE_FIELDS[f.key] ? displayed * SECONDS_PER_MINUTE : displayed;
}

type Tab = 'version' | 'config';

const TABS: { id: Tab; label: string }[] = [
    { id: 'version', label: '版本信息' },
    { id: 'config', label: '全局变量配置' },
];

interface SettingsModalProps {
    state: CentralState | null;
    onClose: () => void;
}

export function SettingsModal({ state, onClose }: SettingsModalProps) {
    const [tab, setTab] = useState<Tab>('version');
    const [restarting, setRestarting] = useState(false);
    const { push } = useNotifications();

    const handleRestart = async () => {
        if (restarting) return;
        if (!window.confirm('确认重启 central 进程？当前 session 会临时中断 ~1 秒。')) return;
        setRestarting(true);
        push({
            text: 'Central 重启中…',
            kind: 'success',
        });
        await restartCentral();
        // Central will exit before responding in most cases; either way we
        // close so the modal doesn't sit on a dead connection.
        onClose();
    };

    return (
        <ModalOverlay title="系统设置" onClose={onClose} size="large">
            <div className="wg-settings-body">
                <div className="wg-settings-main">
                    <div className="wg-modal-nav">
                        {TABS.map((t) => (
                            <div
                                key={t.id}
                                className={`wg-row ${tab === t.id ? 'active' : ''}`}
                                onClick={() => setTab(t.id)}
                            >
                                <span className="wg-row-label">{t.label}</span>
                            </div>
                        ))}
                    </div>
                    <div className="wg-modal-nav-pane">
                        {tab === 'version' && (
                            <VersionPanel
                                state={state}
                                onRestart={() => void handleRestart()}
                                restarting={restarting}
                            />
                        )}
                        {tab === 'config' && <ConfigPanel />}
                    </div>
                </div>
            </div>
        </ModalOverlay>
    );
}

function VersionPanel({
    state,
    onRestart,
    restarting,
}: {
    state: CentralState | null;
    onRestart: () => void;
    restarting: boolean;
}) {
    const version = state?.versions?.['opencode'] ?? '0.2.0';

    return (
        <div>
            <div className="wg-section-title">版本信息</div>
            <KV k="WOGO Central" v={`v${version}`} />
            <KV k="Opencode" v={`v${version}`} />
            <KV k="Openclaw" v="未开发" />
            <div className="wg-modal-actions-row">
                <button
                    type="button"
                    className="wg-btn"
                    onClick={onRestart}
                    disabled={restarting}
                >
                    {restarting ? '重启中…' : '重启 central'}
                </button>
            </div>
        </div>
    );
}

function ConfigPanel() {
    const { push } = useNotifications();
    const [fields, setFields] = useState<ConfigField[] | null>(null);
    const [path, setPath] = useState('');
    const [msg, setMsg] = useState('');
    const [values, setValues] = useState<Record<string, string>>({});
    const [reminderText, setReminderText] = useState('');

    useEffect(() => {
        void fetchConfig().then((snap) => {
            if (!snap) {
                setMsg('无法读取配置');
                return;
            }
            setFields(snap.fields);
            setPath(snap.path);
            setValues(
                Object.fromEntries(
                    snap.fields.map((f) => [f.key, String(displayValue(f, f.value))]),
                ),
            );
            setReminderText(snap.reminderText ?? '');
        });
    }, []);

    const handleSave = async () => {
        if (!fields) return;
        const out: Record<string, number> = {};
        for (const raw of fields) {
            const f = displayField(raw);
            const raw_str = (values[f.key] ?? '').trim();
            const v = Number(raw_str);
            if (!raw_str || !Number.isFinite(v)) {
                setMsg(`保存失败：${f.label} 必须为数字`);
                return;
            }
            const wire = wireValue(f, v);
            if (f.min > 0 && wire < f.min) {
                setMsg(`保存失败：${f.label} 不能小于 ${f.min}`);
                return;
            }
            if (f.max > 0 && wire > f.max) {
                setMsg(`保存失败：${f.label} 不能大于 ${f.max}`);
                return;
            }
            out[f.key] = wire;
        }
        const err = await saveConfig(out, reminderText);
        setMsg(err ? `保存失败: ${err}` : '已保存（重启 central 后生效）');
        push({
            text: err ? `配置保存失败：${err}` : '配置已保存（重启 central 后生效）',
            kind: err ? 'error' : 'success',
        });
    };

    return (
        <div>
            <div className="wg-section-title">全局变量配置</div>
            {!fields ? (
                <div className="wg-empty">加载中…</div>
            ) : (
                <>
                    {fields.map((raw) => {
                        const f = displayField(raw);
                        return (
                            <div key={f.key} className="wg-field">
                                <label>{f.label}</label>
                                <input
                                    className="wg-input"
                                    value={values[f.key] ?? ''}
                                    onChange={(e) =>
                                        setValues((prev) => ({ ...prev, [f.key]: e.target.value }))
                                    }
                                />
                                {f.help && <div className="wg-help">{f.help}</div>}
                            </div>
                        );
                    })}
                    <div className="wg-field">
                        <label htmlFor="reminder-text">提示语（提醒模板）</label>
                        <textarea
                            id="reminder-text"
                            className="wg-input wg-textarea"
                            rows={8}
                            value={reminderText}
                            onChange={(e) => setReminderText(e.target.value)}
                        />
                        <div className="wg-help">
                            %d 为占位符：依次为已静默分钟数、当前提醒次数、每会话最大提醒次数。
                        </div>
                    </div>
                    <div className="wg-note">配置文件: {path}，也可直接编辑该文件</div>
                    {msg && <div className="wg-msg">{msg}</div>}
                    <div className="wg-modal-actions-row">
                        <button type="button" className="wg-btn primary" onClick={() => void handleSave()}>
                            保存
                        </button>
                    </div>
                </>
            )}
        </div>
    );
}

function KV({ k, v }: { k: string; v: string }) {
    return (
        <div className="wg-kv">
            <span className="wg-kv-key">{k}</span>
            <span className="wg-kv-value">{v}</span>
        </div>
    );
}
