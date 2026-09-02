import { useEffect, useState } from 'react';
import { AlertTriangleIcon, CheckIcon, RefreshCwIcon, ShieldCheckIcon } from 'lucide-react';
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

export function ChatGPTHookAuthorization({ local, onAuthorized }: ChatGPTHookAuthorizationProps) {
    const [inspection, setInspection] = useState<ChatGPTHookInspection | null>(null);
    const [message, setMessage] = useState('');
    const [busy, setBusy] = useState(false);

    const inspect = async () => {
        setBusy(true);
        const result = await inspectChatGPTHooks();
        setBusy(false);
        if (!result.ok || !result.inspection) {
            setMessage(result.message);
            return;
        }
        setInspection(result.inspection);
        setMessage(result.inspection.allTrusted ? '当前已加载的 OpenBoss hooks 均已获信任。' : '请先审核下列命令，再单独授权执行。');
        if (result.inspection.allTrusted) onAuthorized?.();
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
                <p>插件文件复制成功不等于自动 session 上报已启用。请在目标 ChatGPT/Codex 机器上安装插件后，用 Codex app-server 的 <code>hooks/list</code> 查看 <code>openboss-eye@openboss-local</code> 的实际命令与 <code>currentHash</code>。</p>
                <p>确认每条命令都是 OpenBoss 的 <code>node .../openboss-EYE.js --hook</code> 后，单独授权这些 hooks，并复查所有实际加载项为 <code>trusted</code>。最后完整退出并重新打开 ChatGPT，再发一条普通消息。</p>
            </div>
        );
    }

    return (
        <div className="wg-chatgpt-hooks">
            <div className="wg-chatgpt-hooks-title"><ShieldCheckIcon className="size-4" />单独授权 ChatGPT 生命周期 Hooks</div>
            <p>这些 hooks 会在会话开始、用户发送消息、工具调用和会话结束时运行本地命令，将当前 session 上报到 OpenBoss Center。安装插件本身不会自动授予此权限。</p>
            {inspection && (
                <>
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
                </>
            )}
            <div className="wg-ig-actions-row">
                <button type="button" className="wg-btn secondary" disabled={busy} onClick={() => void inspect()}><RefreshCwIcon className="size-3.5" />重新检查</button>
                {!inspection?.allTrusted && inspection && (
                    <button type="button" className="wg-btn primary" disabled={busy || inspection.hooks.length === 0} onClick={() => void authorize()}><CheckIcon className="size-3.5" />我已审核，同意执行并授权</button>
                )}
            </div>
            {message && <div className={`wg-agp-msg ${inspection?.allTrusted ? 'ok' : 'err'}`}>{message}</div>}
            {inspection?.allTrusted && <div className="wg-note">Hooks 已获信任。请完整退出 ChatGPT（Command+Q）并重新打开，然后发送一条普通消息验证 session 自动进入 Center。</div>}
        </div>
    );
}
