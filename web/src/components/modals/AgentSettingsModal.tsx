import { ModalOverlay } from '@/components/ModalOverlay';

interface AgentSettingsModalProps {
    /** Name of the agent software this plugin module is for (e.g. "OpenCode"). */
    agent: string;
    /** Close the modal (top-right X, Escape, or overlay click). */
    onClose: () => void;
}

/**
 * Central modal for a single agent's plugin module — mirrors the
 * "插件管理 → <agent>" module from system settings. Opened from the gear
 * button on sidebar agent rows.
 *
 * Body shows "安装详情" (install details) and "重新安装" (reinstall) actions.
 * Both are placeholder buttons for now — no backend wiring.
 */
export function AgentSettingsModal({ agent, onClose }: AgentSettingsModalProps) {
    return (
        <ModalOverlay title={`${agent} 插件`} onClose={onClose} size="small">
            <div className="wg-agent-settings-body">
                <div className="wg-section-title">安装详情</div>
                <div className="wg-kv">
                    <span className="wg-kv-key">插件名称</span>
                    <span className="wg-kv-value">{agent}</span>
                </div>
                <div className="wg-kv">
                    <span className="wg-kv-key">安装状态</span>
                    <span className="wg-kv-value">已安装</span>
                </div>

                <div className="wg-modal-actions-row">
                    <button
                        type="button"
                        className="wg-btn"
                        onClick={() => {
                            // Placeholder — no backend wiring required.
                        }}
                    >
                        安装详情
                    </button>
                    <button
                        type="button"
                        className="wg-btn primary"
                        onClick={() => {
                            // Placeholder — no backend wiring required.
                        }}
                    >
                        重新安装
                    </button>
                </div>
                <div className="wg-note">插件管理模块（占位）— 后端接入后在此展示真实安装信息。</div>
            </div>
        </ModalOverlay>
    );
}