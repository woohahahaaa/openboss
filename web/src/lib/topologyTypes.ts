/** 节点定义：与 center/internal/topology 返回的 JSON 对齐。字段命名必须
 *  与后端 struct tag 一致（id/name/language/filePath/description/params/
 *  {name,type,hasDefault,defaultText}/returnType/reportsDebug/…）。 */

export type NodeLanguage = 'go' | 'typescript';

export interface ParamInfo {
    name: string;
    type: string;
    hasDefault: boolean;
    defaultText: string;
    role?: 'in' | 'config';
    help?: string;
    enum?: string[];
    /** 控件形态覆盖（layout 组件 → 控件形态的映射，由 ui-layout.tsx 的组件
     *  注册表贴到参数上；缺省按类型推导）。 */
    widget?: string;
}

export interface FunctionNode {
    id: string;
    name: string;
    language: NodeLanguage;
    filePath: string;
    description: string;
    params: ParamInfo[];
    /** @ui layout：卡片正文的行式布局（行数组 + {"repeat":组名}；元素用 component
     *  取代 type+widget）。前端在 ui-spec.ts 宽松解析；缺失 = 极老快照，卡片
     *  按参数声明顺序平铺兜底（旧 widgets/parts 字段已删除）。 */
    layout?: unknown;
    /** @ui groups：可重复行区声明（组名 → {row, addLabel, addStart, removable}）。 */
    groups?: unknown;
    /** @ui elements：命名元素表（layout 行里的字符串引用先在这里解析；可选）。 */
    elements?: unknown;
    outs?: Array<{ name: string; help?: string }>;
    returnType: string;
    /** 后端扫描器检测到节点源文件里有 debug console 上报调用（AST 级，
     *  base.reportToDebugConsole / reportEyeEvent / debuglog.Append 等）。 */
    reportsDebug?: boolean;
    /** 面板隐藏节点：扫描保留（历史画布可还原、引擎可执行），添加菜单不展示。 */
    hidden?: boolean;
    /** 节点角色（扫描器 @role 注解）：trigger = 触发器容器类型；
     *  generic = 通用节点（允许用户加自定义输入行）。普通节点不出现。 */
    role?: string;
    /** 触发器种类（@triggerkind）：timer | event。 */
    triggerKind?: 'timer' | 'event';
    /** Timer 触发器的周期参数名（@periodparam，缺省 periodSeconds）。 */
    periodParam?: string;
}

export interface ScanResult {
    rootName: string;
    dir: string;
    fileCount: number;
    nodeCount: number;
    nodes: FunctionNode[];
}