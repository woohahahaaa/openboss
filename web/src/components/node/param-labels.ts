// 参数显示名（扫描器只给英文名 + help，这里补中文语义名）。
// 函数节点卡片、编组面板的「暴露参数」区块、以及「暴露到父级」生成的面板标签
// 共用同一套名字（卡片与面板不会各说各话）；独立成模块是为了让组件文件只导出
// 组件（react-refresh 规则）。

/** 个别节点的参数显示名覆盖（键 = 节点名）。 */
const NODE_INPUT_LABELS: Record<string, Record<string, string>> = {
    'Json Merge': { value: '值', field: '字段名' },
    JsonMerge: { value: '值', field: '字段名' },
};

/** 输入参数的语义名（扫描器只给英文名 + help，这里补中文显示名）。 */
const INPUT_LABELS: Record<string, string> = {
    data: '数据包',
    matchFields: '定位字段',
    op: '操作',
    writeFields: '写入字段',
    newValues: '新值',
    rules: '规则',
    value: '常量值',
    field: '字段',
    defaultValue: '默认值',
    arrayField: '数组字段',
    sessionFields: '会话字段',
    maxLoops: '最大循环',
    breakCondition: '跳出条件',
    delaySeconds: '延迟秒',
    states: '状态清单',
    periodSeconds: '周期秒',
    remindSource: '提醒来源',
    remindText: '提醒文案',
    createIfMissing: '无记录则新建',
    createValues: '新建补充',
    writeValues: '写入值',
    valueType: '值类型',
};

/** paramDisplayLabel 参数在界面上的显示名（节点级覆盖 → 通用语义名 → 原名）。 */
export function paramDisplayLabel(nodeName: string | undefined, param: string): string {
    return NODE_INPUT_LABELS[nodeName ?? '']?.[param] ?? INPUT_LABELS[param] ?? param;
}
