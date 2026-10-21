export const OP_VERBS: Record<string, string> = {
    copy: '复制文件',
    copyDir: '复制目录',
    remove: '删除',
    modify: '替换内容',
    jsonSet: '写入配置',
    append: '追加配置',
    blockReplace: '写入指纹块',
    blockRemove: '移除指纹块',
    fetchAgentMd: 'Agent.md监控',
    // 不是复制现成文件：安装时从 Center 现取当前的工具说明文本，写到插件目
    // 录的 tool-guide.md（统一 boss 工具启动时读它当描述）。
    toolGuide: '写入工具说明',
};