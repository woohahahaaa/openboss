/**
 * 安装/更新插件后要提示用户重启的宿主软件名。
 *
 * 以 manifest 的 restartHint 为准：agent id 不等于用户看到的软件名
 * （workbuddy → WorkBuddy、chatgpt → ChatGPT / Codex），Center 也只能重启
 * 少数宿主，所以文案必须由插件包自己声明。没有声明时退回 agent 显示名，
 * 保证任何 agent 都不会出现「装完了但没提要重启」的空档。
 */
export function restartHintText(hint: string | undefined, fallback: string): string {
    const text = hint?.trim();
    return text ? text : fallback;
}
