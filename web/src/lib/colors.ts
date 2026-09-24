/**
 * stateColor 调色板与渲染工具。
 *
 * 约定：stateColor 字段**存储十六进制色值**（如 "#4cc157"），不再使用
 * green/orange/red/gray 这类颜色名。以下常量是画布默认调色板的十六进制
 * 取值（由原 oklch 观感换算而来），仅用于：
 *   - 旧数据迁移（颜色名 → 十六进制）；
 *   - 语义化聚合（移动端状态灯识别“红/绿”两种颜色）。
 */
export const STATE_COLORS = {
    green: '#4cc157',
    orange: '#f07900',
    red: '#f4514f',
    gray: '#868686',
} as const;

const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** stateColor 字段值 → 可渲染的 CSS 颜色；非法/空值一律白色兜底。 */
export function chipColor(value: unknown): string {
    const raw = String(value ?? '').trim();
    return HEX_COLOR.test(raw) ? raw : '#ffffff';
}

/** 颜色值 → 语义 tone（仅识别调色板里的红/绿），无法识别时返回 null。 */
export function stateColorTone(value: string | undefined): 'green' | 'red' | null {
    if (value === STATE_COLORS.red) return 'red';
    if (value === STATE_COLORS.green) return 'green';
    return null;
}
