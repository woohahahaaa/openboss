import { Component, useEffect, useState, type ReactNode } from 'react';
import { AlertTriangleIcon, CheckIcon, ChevronRightIcon, RefreshCwIcon, ShieldCheckIcon } from 'lucide-react';
import {
    authorizeChatGPTHooks,
    inspectChatGPTHooks,
    type ChatGPTHookInspection,
} from '@/lib/api';

/**
 * 渲染上游的极端数据（超长命令、异常 trustStatus 等）不应让整个页面
 * 白屏/黑屏：任何渲染异常都在这里拦截，降级为一条可读错误消息。
 * （WKWebView 崩溃是引擎层问题无法用 JS 拦截，但 React 渲染崩溃可以。）
 */
class HookBlockBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    componentDidCatch(error: unknown) {
        console.error('[openboss] ChatGPTHookAuthorization render failed:', error);
    }
    render() {
        if (this.state.failed) {
            return (
                <div className="wg-chatgpt-hooks">
                    <div className="wg-chatgpt-hooks-title"><AlertTriangleIcon className="size-4" />Hook 信息渲染失败</div>
                    <p>无法显示 Hook 授权详情。请尝试重新打开安装窗口；若持续出现请升级应用。</p>
                </div>
            );
        }
        return this.props.children;
    }
}

interface ChatGPTHookAuthorizationProps {
    /** Set after a successful file install, or false for the remote/manual guide. */
    local: boolean;
    /** 详情表默认展开：嵌在安装步骤行里时用（行本身已经是"展开"状态了）。 */
    defaultExpanded?: boolean;
    onAuthorized?: () => void;
}

export function ChatGPTHookAuthorization({ local, defaultExpanded, onAuthorized }: ChatGPTHookAuthorizationProps) {
    return (
        <HookBlockBoundary>
            <HookBlock local={local} defaultExpanded={defaultExpanded} onAuthorized={onAuthorized} />
        </HookBlockBoundary>
    );
}

function HookBlock({ local, defaultExpanded, onAuthorized }: ChatGPTHookAuthorizationProps) {
    const [inspection, setInspection] = useState<ChatGPTHookInspection | null>(null);
    const [message, setMessage] = useState('');
    const [busy, setBusy] = useState(false);
    // The TOML/hook table is collapsed by default; the status line is the
    // toggle (its leading arrow rotates), and the buttons stay visible so the
    // user can re-check anytime without scrolling.
    const [expanded, setExpanded] = useState(!!defaultExpanded);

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
        const result = await authorizeChatGPTHooks('', (inspection.hooks ?? []).map((hook) => hook.key));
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

    const hooks = inspection?.hooks ?? [];
    const unloadedEvents = inspection?.unloadedEvents ?? [];
    const counts = inspection
        ? {
              total: hooks.length,
              ok: hooks.filter((h) => h.trustStatus === 'trusted' || h.trustStatus === 'managed').length,
          }
        : null;

    return (
        <div className="wg-chatgpt-hooks">
            <div className="wg-chatgpt-hooks-title"><ShieldCheckIcon className="size-4" />单独授权 ChatGPT 生命周期 Hooks</div>
            <div className="wg-chatgpt-hooks-tip">
                <span>授权后，ChatGPT 每次开始对话、回复或调用工具时都会自动把动态告诉 Center，这样监控才能看到你的会话。仅复制插件不会自动开启，需要你点一下授权（技术上也就会往 <code>{inspection?.configPath ?? '~/.codex/config.toml'}</code> 写入 hook 信任配置）。</span>
            </div>

            {inspection?.allTrusted && (
                <div className="wg-chatgpt-hooks-note"><AlertTriangleIcon className="size-4 wg-chatgpt-hooks-note-mark" />授权完成后，请完整退出并重新打开 ChatGPT（Command+Q）。</div>
            )}
            <div className="wg-chatgpt-hooks-actions">
                <button
                    type="button"
                    className={`wg-chatgpt-hooks-status ${expanded ? 'open' : ''}`}
                    aria-expanded={expanded}
                    onClick={() => setExpanded((v) => !v)}
                    title={expanded ? '折叠详情' : '展开详情'}
                >
                    {inspection?.allTrusted ? (
                        <span className="ok"><ChevronRightIcon className="size-4" />当前 OpenBoss hooks 均已通过授权。</span>
                    ) : counts ? (
                        <span className="warn"><ChevronRightIcon className="size-4" />共 {counts.total} 项，通过 {counts.ok} 项，未通过 {counts.total - counts.ok} 项</span>
                    ) : message ? (
                        <span className="warn"><ChevronRightIcon className="size-4" />{message}</span>
                    ) : null}
                </button>
                <div className="wg-chatgpt-hooks-actions-buttons">
                    <button type="button" className="wg-btn secondary" disabled={busy} onClick={() => void inspect()}><RefreshCwIcon className="size-3.5" />重新检查</button>
                    {!inspection?.allTrusted && inspection && (
                        <button type="button" className="wg-btn primary" disabled={busy || hooks.length === 0} onClick={() => void authorize()}><CheckIcon className="size-3.5" />我已审核，同意执行并授权</button>
                    )}
                </div>
            </div>

            {expanded && inspection && (
                <div className="wg-chatgpt-hooks-detail">
                    <div className="wg-chatgpt-hooks-path">配置将写入：<code>{inspection.configPath}</code></div>
                    <table className="wg-ig-table wg-chatgpt-hooks-table">
                        <thead><tr><th>事件</th><th>实际命令</th><th>状态</th></tr></thead>
                        <tbody>{hooks.map((hook) => (
                            <tr key={hook.key}>
                                <td>{hook.eventName}</td>
                                <td className="wg-ig-path"><code>{hook.command}</code></td>
                                <td className={hook.trustStatus === 'trusted' || hook.trustStatus === 'managed' ? 'wg-ig-stage ok' : 'wg-ig-stage'}>{hook.trustStatus}</td>
                            </tr>
                        ))}</tbody>
                    </table>
                    {unloadedEvents.length > 0 && <p className="wg-chatgpt-hooks-warning">当前 Codex 未加载：{unloadedEvents.join('、')}。这些事件不会被授信。</p>}
                    {(inspection.warnings ?? []).map((warning) => <p className="wg-chatgpt-hooks-warning" key={warning}>{warning}</p>)}
                    {(inspection.errors ?? []).map((error) => <p className="wg-chatgpt-hooks-warning" key={error}>{error}</p>)}
                </div>
            )}
        </div>
    );
}