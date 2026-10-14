/**
 * stateColor 调色板与渲染工具。
 *
 * 约定：stateColor 字段**存储十六进制色值**（如 "#4cc157"），不再使用
 * green/orange/red/gray 这类颜色名。以下常量是画布默认调色板的十六进制
 * 取值（由原 oklch 观感换算而来），仅用于：
 *   - 旧数据迁移（颜色名 → 十六进制）；
 *   - 显示兜底（非法/空值一律白色，见 chipColor）。
 *
 * 会话列表的进度段/静默倒计时与会话计数（working）读系统设置 →「特殊 state
 * 标记」里的状态清单（见 lib/types.ts 的 StatusDisplayConfig / metaLineParts /
 * sessionCensus）；Agent 状态灯不看清单，取全部会话 stateColor 的 OKLab 平均色
 * （averageStateColors，没有有效色值时 AGENT_LAMP_FALLBACK）。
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

/** 颜色值 → 语义 tone（仅识别调色板里的红/绿），无法识别时返回 null。
 *  保留作显示兜底/旧数据迁移用；显示判定不再依赖它（见文件头注释）。 */
export function stateColorTone(value: string | undefined): 'green' | 'red' | null {
    if (value === STATE_COLORS.red) return 'red';
    if (value === STATE_COLORS.green) return 'green';
    return null;
}

// --- Agent 状态灯的平均色 ----------------------------------------------------

/** 状态灯的无效兜底色：没有会话或没有任何有效 stateColor 时用它。只取这个
 *  色值本身，与画布/节点里同值的灰没有任何逻辑耦合。 */
export const AGENT_LAMP_FALLBACK = '#868686';

interface Oklab {
    L: number;
    a: number;
    b: number;
}

/** sRGB 0..1 → 线性光。 */
function srgbToLinear(c: number): number {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** 线性光 → sRGB 0..1。 */
function linearToSrgb(c: number): number {
    return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** 有效十六进制（#RGB / #RGBA / #RRGGBB / #RRGGBBAA，alpha 忽略）→ OKLab；
 *  非法/空值返回 null。 */
function hexToOklab(value: string | undefined): Oklab | null {
    if (typeof value !== 'string') return null;
    const m = HEX_COLOR.exec(value.trim());
    if (!m) return null;
    let hex = m[1];
    if (hex.length === 4) hex = hex.slice(0, 3);
    if (hex.length === 8) hex = hex.slice(0, 6);
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
    const r = srgbToLinear(parseInt(hex.slice(0, 2), 16) / 255);
    const g = srgbToLinear(parseInt(hex.slice(2, 4), 16) / 255);
    const b = srgbToLinear(parseInt(hex.slice(4, 6), 16) / 255);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m2 = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return {
        L: 0.2104542553 * l + 0.793617785 * m2 - 0.0040720468 * s,
        a: 1.9779984951 * l - 2.428592205 * m2 + 0.4505937099 * s,
        b: 0.0259040371 * l + 0.7827717662 * m2 - 0.808675766 * s,
    };
}

/** OKLab → #rrggbb（越界分量夹到 sRGB 范围）。 */
function oklabToHex(lab: Oklab): string {
    const l_ = lab.L + 0.3963377774 * lab.a + 0.2158037573 * lab.b;
    const m_ = lab.L - 0.1055613458 * lab.a - 0.0638541728 * lab.b;
    const s_ = lab.L - 0.0894841775 * lab.a - 1.291485548 * lab.b;
    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s = s_ * s_ * s_;
    const linear = [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    const to255 = (c: number) => {
        const v = linearToSrgb(Math.min(1, Math.max(0, c)));
        return Math.round(Math.min(1, Math.max(0, v)) * 255);
    };
    return '#' + linear.map((c) => to255(c).toString(16).padStart(2, '0')).join('');
}

/**
 * stateColor 列表的 OKLab 平均色：只统计有效十六进制色值，L/a/b 三个分量各
 * 自取算术平均再转回 sRGB。直接在 RGB 里平均会把互补色（红+绿）混成脏棕，
 * OKLab 里分量平均得到的才是观感上的中间色。没有任何有效色值时返回
 * AGENT_LAMP_FALLBACK。
 */
export function averageStateColors(values: Array<string | undefined>): string {
    const labs: Oklab[] = [];
    for (const v of values) {
        const lab = hexToOklab(v);
        if (lab) labs.push(lab);
    }
    if (labs.length === 0) return AGENT_LAMP_FALLBACK;
    const avg = labs.reduce<Oklab>(
        (acc, lab) => ({
            L: acc.L + lab.L / labs.length,
            a: acc.a + lab.a / labs.length,
            b: acc.b + lab.b / labs.length,
        }),
        { L: 0, a: 0, b: 0 },
    );
    return oklabToHex(avg);
}
