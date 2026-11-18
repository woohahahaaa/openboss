// 画布契约：布局版本窗口（LAYOUT_VERSION / isCompatibleLayoutV）+ 必需功能
// 分支清单（FLOW_FEATURES / hasRequiredCanvasFeatures）。
// 默认图（节点/配置/连线/编组）不在这里维护——权威副本是服务端
// （center/internal/topologystore/default-flow.json，经 GET /api/ui/topology/default-flow
// 提供，引擎跑的就是这份）；加载/重放默认图一律取服务端那份，前端零副本零兜底。

/**
 * 默认图布局版本：默认图定义（节点/配置/连线/编组）发生变化时 +1。
 * 存档会携带构建时的版本号，恢复时版本不匹配 → 丢弃旧档重铺默认图。
 * 这样即使 HMR 期间把旧画布状态写进了新存档（key 升级失灵的场景），
 * 也能靠版本号彻底识别并作废旧状态。
 *
 * 82 = 参数收敛 + 触发器容器（工作流的根）版：画布上的参数一律按普通值
 *      处理；结构能力以 features 标记区分（trigger-scopes），不需要再
 *      churn 版本号：isCompatibleLayoutV 按「无操作迁移」接受上一版，存档
 *      在下一次保存时自然升级到当前版本号。
 */
export const LAYOUT_VERSION = 82;

/** isCompatibleLayoutV 旧档兼容判定（无操作迁移器）：当前版本与上一版都直接
 *  接受——上一版只差「参数收敛 / 触发器容器」这类缺省即兼容的新字段，无需
 *  改写任何数据；更旧的画布仍按老规矩丢弃重铺默认图（结构可能已不兼容）。 */
export function isCompatibleLayoutV(v: unknown): boolean {
    return typeof v === 'number' && v <= LAYOUT_VERSION && v >= LAYOUT_VERSION - 1;
}

/** 画布功能标记：画布自己维护的生命周期分支清单（与中心端
 *  topologystore.requiredCanvasFeatures 同一套字面量）。保存时写入存档顶层
 *  features[]；中心端启动加载时校验：缺任一标记 = 老构建存的画布，备份后按
 *  出厂默认图重建；前端恢复时同样拒绝（回落到服务器默认图）。布局版本号
 *  分不开「同一 layoutV、一个有新分支一个没有」的两份存档，功能清单可以；
 *  以后再加分支能力只需往这里追加，不必为「缺省即兼容」的改动churn版本号。
 *
 *  deleted-branch     会话删除分流（session_deleted → deleted 状态分支）
 *  freeze-countdown   冷冻倒计时（画布写 5 / 读 0；每秒递减由 sheet 服务跑）
 *  deadline-trigger   静默截止到点触发提醒
 *  trigger-scopes     触发器容器（Trigger: Timer / Trigger: Eye Event）：
 *                     工作流的根；旧画布没有触发器容器 = 不会执行 → 必须重建。
 *  remind-failed-terminal
 *                     发送失败达上限的 remind_failed 是终态：移出查询请求常量、
 *                     不再被 poll ok 复活（恢复靠 EYE 上报）。旧画布每 30 秒
 *                     把它写回 working → 重提醒 → 再失败，僵尸循环。
 *  poll-heal-system-error-only
 *                     poll ok 只证明「查得到」：只解除查询故障态
 *                     system_error；sick / deleted / archived /
 *                     parent_archived 不再被 poll ok 写回 working。
 */
export const FLOW_FEATURES = ['deleted-branch', 'freeze-countdown', 'deadline-trigger', 'trigger-scopes', 'remind-failed-terminal', 'poll-heal-system-error-only'] as const;

/** missingCanvasFeatures 存档缺少的必需功能分支（与中心端
 *  topologystore.missingCanvasFeatures 同一套判断）。非数组 = 全缺。 */
export function missingCanvasFeatures(v: unknown): string[] {
    const set = new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    return FLOW_FEATURES.filter((f) => !set.has(f));
}

/** hasRequiredCanvasFeatures 存档是否声明了当前画布的全部必需功能分支。 */
export function hasRequiredCanvasFeatures(v: unknown): boolean {
    return missingCanvasFeatures(v).length === 0;
}

/** 载入画布的检查结论：null = 可直接恢复；否则给出必须重建的原因。
 *  - malformed：不是 JSON 对象 / nodes·edges 不是数组（引擎也跑不动）；
 *  - features：缺必需功能分支（老构建存的画布，见 FLOW_FEATURES）；
 *  - layout：布局版本落在兼容窗口之外（结构可能已不兼容）；
 *  - empty：节点为空（重铺服务端默认图，属正常初始化）。 */
export type CanvasRebuildVerdict =
    | { reason: 'malformed' }
    | { reason: 'features'; missing: string[] }
    | { reason: 'layout' }
    | { reason: 'empty' };

/** canvasRebuildReason 判断一份已解析的画布文档能否直接恢复（判据与
 *  flow-canvas 的载入路径同一套；抽成纯函数便于单测与复用）。 */
export function canvasRebuildReason(data: unknown): CanvasRebuildVerdict | null {
    if (!data || typeof data !== 'object') return { reason: 'malformed' };
    const d = data as Record<string, unknown>;
    if (!Array.isArray(d.nodes) || !Array.isArray(d.edges)) return { reason: 'malformed' };
    const missing = missingCanvasFeatures(d.features);
    if (missing.length > 0) return { reason: 'features', missing };
    if (!isCompatibleLayoutV(d.layoutV)) return { reason: 'layout' };
    if (d.nodes.length === 0) return { reason: 'empty' };
    return null;
}
