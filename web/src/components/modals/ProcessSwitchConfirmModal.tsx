import { ModalOverlay } from '@/components/ModalOverlay';
import { processLocationLabel } from '@/lib/types';
import type { ProcessSummary } from '@/lib/types';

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
            <div className="wg-modal-target">{process.agent} {processLocationLabel(process)} PID {process.pid}</div>
            <div className="wg-kv"><span>Agent</span><strong>{process.agent}</strong></div>
            <div className="wg-kv"><span>位置</span><strong>{processLocationLabel(process)}</strong></div>
            <div className="wg-kv"><span>PID</span><strong>{process.pid}</strong></div>
            <p className="wg-modal-note">
                Central 将从此进程恢复 Session Activity，并且只向它发送控制命令。
            </p>
        </ModalOverlay>
    );
}
