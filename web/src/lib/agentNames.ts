/**
 * Agent 的界面显示名。
 *
 * manifest 里的 agent 是给程序用的 id（chatgpt / deepseek-harness…），界面上一直
 * 靠首字母大写凑，于是出现 "Chatgpt"、"Deepseek-harness"。这里集中给规范写法；
 * 没登记过的 id 仍退回首字母大写，保证新接入的 agent 不会空着。
 */
const DISPLAY_NAMES: Record<string, string> = {
    chatgpt: 'ChatGPT',
    claude: 'Claude Code',
    'deepseek-harness': 'DeepSeek Harness',
    workbuddy: 'WorkBuddy',
    opencode: 'OpenCode',
};

export function agentDisplayName(agent: string): string {
    if (!agent) return '';
    const known = DISPLAY_NAMES[agent];
    if (known) return known;
    return agent.charAt(0).toUpperCase() + agent.slice(1);
}
