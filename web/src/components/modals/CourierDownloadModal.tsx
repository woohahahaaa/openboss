import { useState } from 'react';
import { DownloadIcon } from 'lucide-react';
import { Button } from '@/components/Button';
import { downloadCourierPackage } from '@/lib/courier';

/**
 * 主程序里的「接管远程 Agent」下载弹窗：选择目标电脑的系统版本，下载
 * OpenBoss Courier 安装包。下载后把包拿到那台远程电脑上运行，远程端
 * 自己就是"远程"——它不再显示本弹窗入口，装好插件后只有
 * 「连接 OpenBoss Center」表单。
 */
export function CourierDownloadModal() {
    const [busyFor, setBusyFor] = useState<'mac' | 'win' | null>(null);
    const [error, setError] = useState('');

    const download = async (platform: 'mac' | 'win') => {
        setBusyFor(platform);
        setError('');
        const res = await downloadCourierPackage(platform);
        setBusyFor(null);
        if (!res.ok) setError(res.message || '下载失败');
    };

    return (
        <div className="wg-courier-download">
            <div className="wg-note">
                在远程电脑上接管 Agent，需要先下载一个「OpenBoss Courier」连接器，
                拿到目标电脑上运行。那边打开后会自动扫描可安装的 Agent，
                装好后填写你本机 OpenBoss 的地址即可连回监控。
                请选择目标电脑的系统：
            </div>

            <div className="wg-courier-download-grid">
                <div className="wg-courier-download-card">
                    <div className="wg-courier-download-name">macOS</div>
                    <div className="wg-courier-download-desc">Apple 芯片与 Intel 通用</div>
                    <Button
                        size="sm"
                        variant="primary"
                        disabled={busyFor != null}
                        onClick={() => void download('mac')}
                        icon={<DownloadIcon className="size-3.5" />}
                    >
                        {busyFor === 'mac' ? '下载中…' : '下载 macOS 版'}
                    </Button>
                </div>
                <div className="wg-courier-download-card">
                    <div className="wg-courier-download-name">Windows</div>
                    <div className="wg-courier-download-desc">64 位系统</div>
                    <Button
                        size="sm"
                        variant="primary"
                        disabled={busyFor != null}
                        onClick={() => void download('win')}
                        icon={<DownloadIcon className="size-3.5" />}
                    >
                        {busyFor === 'win' ? '下载中…' : '下载 Windows 版'}
                    </Button>
                </div>
            </div>

            {error && <div className="wg-agp-msg err">{error}</div>}
        </div>
    );
}