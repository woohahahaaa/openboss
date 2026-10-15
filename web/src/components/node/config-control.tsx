// 参数控件本体（控件形态由 widgetOf 从参数声明推导）：bool → 开关行，数字 →
// 数字输入，联合类型 → 下拉，json → 文本域，其余 → 文本。函数卡片配置区、
// 容器面板的「内部参数」区块与 @ui layout 渲染器复用同一套控件
// （见 group.tsx / ui-layout.tsx）。独立成模块是为了让 function-node.tsx 与
// ui-layout.tsx 互相引用时不产生循环导入。

import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { ParamInfo } from '@/lib/topologyTypes';
import { widgetOf } from '@/components/node/node-ui';

export function ConfigControl({
    param,
    value,
    onChange,
}: {
    param: ParamInfo;
    value: string | undefined;
    onChange: (v: string) => void;
}) {
    // 控件形态由参数声明推导（widgetOf，数据驱动）；未编辑过时用声明默认值。
    const widget = widgetOf(param);
    const v = value ?? (param.hasDefault ? param.defaultText : '');
    // 后端 @options 声明的枚举 → 下拉框（如 操作符 / 动作类型 / 写入字段）。
    if (widget === 'enum') {
        const options = param.enum ?? [];
        // 存量值不在候选项里（旧画布的空值 / 已退场的选项）：补一个当前值选项，
        // 控件如实显示存量值——否则受控 select 会回落显示第一个选项（说谎）。
        const stale = !options.includes(v);
        return (
            <select
                value={v}
                onChange={(e) => onChange(e.target.value)}
                className="h-6 w-full rounded border border-input bg-transparent px-1 text-[11px] outline-none nodrag"
            >
                {stale && <option value={v}>{v === '' ? '(未设置)' : v}</option>}
                {options.map((opt) => (
                    <option key={opt} value={opt}>
                        {opt}
                    </option>
                ))}
            </select>
        );
    }
    if (widget === 'bool') {
        return (
            <button
                type="button"
                role="switch"
                aria-checked={v === 'true'}
                onClick={() => onChange(String(v !== 'true'))}
                className="flex h-7 w-full items-center justify-between rounded-md border border-input px-2 text-xs transition-colors hover:bg-muted/50 nodrag"
            >
                <span className="text-muted-foreground">{v === 'true' ? 'true' : 'false'}</span>
                <span
                    className={cn(
                        'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors',
                        v === 'true' ? 'bg-primary' : 'bg-input',
                    )}
                >
                    <span
                        className={cn(
                            'inline-block size-3 rounded-full bg-background shadow transition-transform',
                            v === 'true' ? 'translate-x-3.5' : 'translate-x-0.5',
                        )}
                    />
                </span>
            </button>
        );
    }
    if (widget === 'union') {
        const union = param.type
            .split('|')
            .map((s) => s.trim())
            .filter(Boolean);
        return (
            <select
                value={v}
                onChange={(e) => onChange(e.target.value)}
                className="h-7 w-full rounded-md border border-input bg-transparent px-2 text-xs outline-none nodrag"
            >
                {union.map((opt) => (
                    <option key={opt} value={opt}>
                        {opt.replace(/^['"]|['"]$/g, '')}
                    </option>
                ))}
            </select>
        );
    }
    if (widget === 'json') {
        return (
            <textarea
                rows={3}
                value={v}
                placeholder={param.defaultText || '{"字段":"值"}'}
                onChange={(e) => onChange(e.target.value)}
                className="block w-full resize-y rounded-md border border-input bg-transparent px-2 py-1 font-mono text-[10px] leading-snug outline-none nodrag nowheel"
            />
        );
    }
    if (widget === 'digits' || widget === 'number') {
        // 周期秒（digits）只许纯数字：带空格/字母的值会让「入口仲裁」与「实际
        // 触发」各说各话（后端已兼容 TrimSpace，前端直接从输入挡掉）。
        const digitsOnly = widget === 'digits';
        return (
            <Input
                className="h-6 text-ellipsis text-[11px] nodrag"
                type={digitsOnly ? 'text' : 'number'}
                inputMode={digitsOnly ? 'numeric' : undefined}
                placeholder={param.defaultText}
                value={v}
                onChange={(e) => onChange(digitsOnly ? e.target.value.replace(/\D+/g, '') : e.target.value)}
            />
        );
    }
    return (
        <Input
            className="h-6 text-ellipsis text-[11px] nodrag"
            type="text"
            placeholder={param.defaultText || '填入值'}
            value={v}
            onChange={(e) => onChange(e.target.value)}
        />
    );
}
