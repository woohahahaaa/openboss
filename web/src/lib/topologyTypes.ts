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
}

export interface FunctionNode {
    id: string;
    name: string;
    language: NodeLanguage;
    filePath: string;
    description: string;
    params: ParamInfo[];
    outs?: Array<{ name: string; help?: string }>;
    returnType: string;
    /** 后端扫描器检测到节点源文件里有 debug console 上报调用（AST 级，
     *  base.reportToDebugConsole / reportEyeEvent / debuglog.Append 等）。 */
    reportsDebug?: boolean;
    /** 面板隐藏节点：扫描保留（历史画布可还原、引擎可执行），添加菜单不展示。 */
    hidden?: boolean;
}

export interface ScanResult {
    rootName: string;
    dir: string;
    fileCount: number;
    nodeCount: number;
    nodes: FunctionNode[];
}