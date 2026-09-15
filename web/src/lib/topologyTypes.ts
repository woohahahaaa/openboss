// 逻辑拓扑节点定义：与 center/internal/topology 返回的 JSON 对齐。
// 字段命名必须与后端 struct tag 一致（id/name/language/filePath/
// description/params/{name,type,hasDefault,defaultText}/returnType/…）。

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
}

export interface ScanResult {
    rootName: string;
    dir: string;
    fileCount: number;
    nodeCount: number;
    nodes: FunctionNode[];
}