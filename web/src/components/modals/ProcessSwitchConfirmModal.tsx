import { ModalOverlay } from '@/components/ModalOverlay';
import { hostLabel, type ProcessSummary } from '@/lib/types';
import { agentDisplayName } from '@/lib/agentNames';

interface ProcessSwitchConfirmModalProps {
    process: ProcessSummary;
    loading: boolean;
    error: string | null;
    onCancel: () => void;
    onConfirm: () => void;
}

export function ProcessSwitchConfirmModal({
    process,
    loading,
    error,
    onCancel,
    onConfirm,
}: ProcessSwitchConfirmModalProps) {
    return (
        <ModalOverlay
            title="切换监控进程"
            size="small"
            onClose={onCancel}
            status={error ?? undefined}
            actions={[
                { label: '取消', onClick: onCancel, disabled: loading },
                { label: loading ? '切换中…' : '确认切换', onClick: onConfirm, variant: 'primary', disabled: loading },
            ]}
        >
            <div className="wg-kv"><span>Agent</span><strong>{agentDisplayName(process.agent)}</strong></div>
            <div className="wg-kv"><span>位置 / Group</span><strong>{hostLabel(process.location, process.groupID)} / {process.groupID}</strong></div>
            <div className="wg-kv"><span>PID</span><strong>{process.pid}</strong></div>
            <p className="wg-modal-note">center将只监控该进程。</p>
        </ModalOverlay>
    );
}
