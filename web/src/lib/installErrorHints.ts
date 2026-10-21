/**
 * 安装失败的"下一步查什么"。
 *
 * 报错原文照旧显示（它是排障的唯一线索），这里只按已知的失败种类补一句可操作
 * 的提示。规则只认我们自己后端/安装器产出的固定前缀，不做模糊的自然语言猜测：
 * 命中不了就返回 null，宁可少提示也不要给错方向。
 */
interface HintRule {
    test: RegExp;
    hint: string;
}

const RULES: HintRule[] = [
    {
        test: /Codex CLI not found/i,
        hint: '请检查 ChatGPT 桌面版是否已正确安装（codex 随它一起装好，在 ChatGPT.app/Contents/Resources/codex），或把 codex 放进 PATH 后重试。',
    },
    {
        test: /codex hooks: install /i,
        hint: 'codex 没能重新加载插件。请检查 ChatGPT 版本是否支持本地插件市场，以及 ~/.codex 目录是否可写。',
    },
    {
        test: /没有发现已加载的 OpenBoss hooks|no hook keys selected|hooks\/list|app-server|one or more selected hooks/i,
        hint: 'codex 没有报出插件的 hooks。请检查插件是否已装到 ~/.plugins/openboss-eye、ChatGPT 版本是否支持 hooks；必要时完整退出再打开 ChatGPT 后重试。',
    },
    {
        test: /permission denied|operation not permitted|EACCES|EPERM/i,
        hint: '目标位置没有写权限。请检查该目录的归属与权限（是否被系统或沙箱保护），或用有权限的账户重试。',
    },
    {
        test: /no such file or directory|ENOENT/i,
        hint: '有路径不存在。请检查目标目录是否需要先创建、以及插件源码是否完整。',
    },
    {
        test: /eye 源码未找到|installer: read package root/i,
        hint: '找不到随应用一起分发的 EYE 插件源。请检查 OpenBoss 安装是否完整（安装目录下的 EYE/ 是否存在），必要时重装 OpenBoss。',
    },
    {
        test: /no BodyFetcher|no GuideFetcher|unhandled op|unsupported restart process/i,
        hint: '安装器和插件包对不上（内部错误）。请把 OpenBoss 升级到最新版本再重试，仍失败请把上面原文发给我们。',
    },
    {
        test: /json|marketplace\.json/i,
        hint: '写配置文件失败。请检查对应的 JSON 是否可写、内容是否被其它程序改坏。',
    },
];

/** 返回给用户看的补充提示；没有匹配的规则时返回 null。 */
export function installErrorHint(message: string | null | undefined): string | null {
    if (!message) return null;
    for (const rule of RULES) {
        if (rule.test.test(message)) return rule.hint;
    }
    return null;
}
