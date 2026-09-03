import { useEffect, useState } from 'react';
import { AlertTriangleIcon, CheckCircle2Icon, CheckIcon, ChevronRightIcon, RefreshCwIcon, ShieldCheckIcon } from 'lucide-react';
import {
    authorizeChatGPTHooks,
    inspectChatGPTHooks,
    type ChatGPTHookInspection,
} from '@/lib/api';

interface ChatGPTHookAuthorizationProps {
    /** Set after a successful file install, or false for the remote/manual guide. */
    local: boolean;
    onAuthorized?: () => void;
}

const demoInspection: ChatGPTHookInspection = {
    pluginId: 'openboss-eye',
    configPath: '~/.codex/config.toml',
    hooks: [
        {
            key: 'SessionStart',
            eventName: 'SessionStart',
            command: 'openboss-eye hooks session.start',
            currentHash: '',
            enabled: true,
            source: '',
            sourcePath: '',
            pluginId: 'openboss-eye',
            trustStatus: 'trusted',
            timeoutSec: 15,
        },
        {
            key: 'PreToolUse',
            eventName: 'PreToolUse',
            command: 'openboss-eye hooks pre_tool_use',
            currentHash: '',
            enabled: true,
            source: '',
            sourcePath: '',
            pluginId: 'openboss-eye',
            trustStatus: 'untrusted',
            timeoutSec: 15,
        },
    ],
    declaredEvents: [],
    unloadedEvents: [],
    warnings: [],
    errors: [],
    allTrusted: false,
};

export function ChatGPTHookAuthorization({ local, onAuthorized }: ChatGPTHookAuthorizationProps) {
    const [inspection, setInspection] = useState<ChatGPTHookInspection | null>(null);
    const [message, setMessage] = useState('');
    const [busy, setBusy] = useState(false);
    // The TOML/hook table is collapsed by default; the tip + actions stay
    // visible so the user can re-check anytime without scrolling.
    const [expanded, setExpanded] = useState(false);
    // Temporary preview of the not-all-trusted state (removed after review).
    const [previewDenied, setPreviewDenied] = useState(false);

    const inspect = async () => {
        setBusy(true);
        const result = await inspectChatGPTHooks();
        setBusy(false);
        if (!result.ok || !result.inspection) {
            setMessage(result.message);
            return;
        }
        setInspection(result.inspection);
    };

    useEffect(() => {
        if (local) void inspect();
    }, [local]);

    const authorize = async () => {
        if (!inspection) return;
        setBusy(true);
        const result = await authorizeChatGPTHooks('', inspection.hooks.map((hook) => hook.key));
        setBusy(false);
        setMessage(result.message);
        if (result.ok && result.inspection) {
            setInspection(result.inspection);
            onAuthorized?.();
        }
    };

    if (!local) {
        return (
            <div className="wg-chatgpt-hooks">
                <div className="wg-chatgpt-hooks-title"><AlertTriangleIcon className="size-4" />ChatGPT Hook 授权必须在目标机器完成</div>
                <p>请在该目标机器上完成同样的授权：用 Codex 的 <code>hooks/list</code> 检查 openboss-eye 的 hook 命令并单独信任，随后完整重启 ChatGPT。</p>
            </div>
        );
    }

    const shown = previewDenied ? demoInspection : inspection;
    const counts = shown
        ? {
              total: shown.hooks.length,
              ok: shown.hooks.filter((h) => h.trustStatus === 'trusted' || h.trustStatus === 'managed').length,
          }
        : null;

    return (
        <div className="wg-chatgpt-hooks">
            <button type="button" className="wg-chatgpt-hooks-preview-toggle" onClick={() => setPreviewDenied((v) => !v)}>
                {previewDenied ? '退出假状态（恢复实际已通过）' : '预览假状态（未通过）'}
            </button>
            <div className="wg-chatgpt-hooks-title"><ShieldCheckIcon className="size-4" />单独授权 ChatGPT 生命周期 Hooks</div>
            <div className="wg-chatgpt-hooks-tip">
                <button
                    type="button"
                    className={`wg-chatgpt-hooks-toggle ${expanded ? 'open' : ''}`}
                    aria-expanded={expanded}
                    onClick={() => setExpanded((v) => !v)}
                    title={expanded ? '折叠详情' : '展开详情'}
                >
                    <ChevronRightIcon className="size-3.5" />
                </button>
                <span>授权后，ChatGPT 每次开始对话、回复或调用工具时都会自动把动态告诉 Center，这样监控才能看到你的会话。仅复制插件不会自动开启，需要你点一下授权（技术上也就会往 <code>{inspection?.configPath ?? '~/.codex/config.toml'}</code> 写入 hook 信任配置）。</span>
            </div>

            {expanded && inspection && (
                <div className="wg-chatgpt-hooks-detail">
                    <div className="wg-chatgpt-hooks-path">配置将写入：<code>{inspection.configPath}</code></div>
                    <table className="wg-ig-table wg-chatgpt-hooks-table">
                        <thead><tr><th>事件</th><th>实际命令</th><th>状态</th></tr></thead>
                        <tbody>{(inspection.hooks ?? []).map((hook) => (
                            <tr key={hook.key}>
                                <td>{hook.eventName}</td>
                                <td className="wg-ig-path"><code>{hook.command}</code></td>
                                <td className={hook.trustStatus === 'trusted' || hook.trustStatus === 'managed' ? 'wg-ig-stage ok' : 'wg-ig-stage'}>{hook.trustStatus}</td>
                            </tr>
                        ))}</tbody>
                    </table>
                    {inspection.unloadedEvents.length > 0 && <p className="wg-chatgpt-hooks-warning">当前 Codex 未加载：{inspection.unloadedEvents.join('、')}。这些事件不会被授信。</p>}
                    {(inspection.warnings ?? []).map((warning) => <p className="wg-chatgpt-hooks-warning" key={warning}>{warning}</p>)}
                    {(inspection.errors ?? []).map((error) => <p className="wg-chatgpt-hooks-warning" key={error}>{error}</p>)}
                </div>
            )}

            {shown?.allTrusted && (
                <div className="wg-chatgpt-hooks-note"><AlertTriangleIcon className="size-4 wg-chatgpt-hooks-note-mark" />授权完成后，请完整退出并重新打开 ChatGPT（Command+Q）。</div>
            )}
            <div className="wg-ig-actions-row wg-chatgpt-hooks-actions">
                <div className="wg-chatgpt-hooks-status">
                    {shown?.allTrusted ? (
                        <span className="ok"><CheckCircle2Icon className="size-4" />当前 OpenBoss hooks 均已通过授权。</span>
                    ) : counts ? (
                        <span className="warn">共 {counts.total} 项，通过 {counts.ok} 项，未通过 {counts.total - counts.ok} 项</span>
                    ) : message ? (
                        <span className="warn">{message}</span>
                    ) : null}
                </div>
                <div className="wg-chatgpt-hooks-actions-buttons">
                    <button type="button" className="wg-btn secondary" disabled={busy} onClick={() => void inspect()}><RefreshCwIcon className="size-3.5" />重新检查</button>
                    {!shown?.allTrusted && shown && (
                        <button type="button" className="wg-btn primary" disabled={busy || shown.hooks.length === 0} onClick={() => { if (previewDenied) return; void authorize(); }}><CheckIcon className="size-3.5" />我已审核，同意执行并授权</button>
                    )}
                </div>
            </div>
        </div>
    );
}