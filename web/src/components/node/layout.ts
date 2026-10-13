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
 * 82 = 编组参数提升（data.exposed / {"$expose":…} 链接对象）。
 *     这一版**不需要迁移数据**：旧画布没有 exposed / 链接 = 参数全是字面量，
 *     与新版语义完全一致（见 isCompatibleLayoutV：上一版按「无操作迁移」直接
 *     接受，存档在下一次保存时自然升级到当前版本号）。
 */
export const LAYOUT_VERSION = 82;

/** isCompatibleLayoutV 旧档兼容判定（无操作迁移器）：当前版本与上一版都直接
 *  接受——上一版只差「暴露参数」这类缺省即兼容的新字段，无需改写任何数据；
 *  更旧的画布仍按老规矩丢弃重铺默认图（结构可能已不兼容）。 */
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
 *  deleted-branch    会话删除分流（session_deleted → deleted 状态分支）
 *  class-backfill    状态班级回填（StateClass 自动归类）
 *  frozen            Frozen 冻结计算（静默截止前的冻结期）
 *  deadline-trigger  静默截止到点触发提醒
 */
export const FLOW_FEATURES = ['deleted-branch', 'class-backfill', 'frozen', 'deadline-trigger'] as const;

/** hasRequiredCanvasFeatures 存档是否声明了当前画布的全部必需功能分支。 */
export function hasRequiredCanvasFeatures(v: unknown): boolean {
    if (!Array.isArray(v)) return false;
    const set = new Set(v.filter((x): x is string => typeof x === 'string'));
    return FLOW_FEATURES.every((f) => set.has(f));
}
