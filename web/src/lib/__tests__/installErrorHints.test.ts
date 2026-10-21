// installErrorHints 纯逻辑单测：只认我们自己产出的错误前缀，命中不了返回 null，
// 不允许把无关报错硬塞一句提示。

import { describe, expect, it } from 'vitest';
import { installErrorHint } from '@/lib/installErrorHints';

describe('installErrorHint', () => {
    it('codex 不存在 → 指向 ChatGPT 桌面版', () => {
        const hint = installErrorHint('codex hooks: Codex CLI not found');
        expect(hint).toContain('ChatGPT 桌面版');
    });

    it('hooks 没加载 → 指向插件安装位置与 ChatGPT 版本', () => {
        expect(
            installErrorHint('codex hooks: 没有发现已加载的 OpenBoss hooks（插件可能还没生效）'),
        ).toContain('~/.plugins/openboss-eye');
    });

    it('权限错误 → 指向目录权限', () => {
        expect(installErrorHint('installer: copy a -> b: open b: permission denied')).toContain(
            '写权限',
        );
    });

    it('安装器与插件包不匹配（内部错误）→ 提示升级 OpenBoss', () => {
        expect(installErrorHint('installer: unhandled op "whatever"')).toContain('升级');
    });

    it('认不出的报错 → 不硬加提示', () => {
        expect(installErrorHint('something exploded')).toBeNull();
        expect(installErrorHint('')).toBeNull();
        expect(installErrorHint(null)).toBeNull();
    });
});
