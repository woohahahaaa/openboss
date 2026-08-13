export type HelpItem = { label: string; keys: string[] };

export function HelpBar({ items }: { items: HelpItem[] }) {
    return (
        <div className="wg-helpbar">
            {items.map((it, i) => (
                <div key={i} className="wg-help-group">
                    {it.keys.map((k) => (
                        <span key={k} className={`wg-key ${k.length > 1 ? 'wg-key-arrow' : ''}`}>
                            {k}
                        </span>
                    ))}
                    {it.label}
                </div>
            ))}
        </div>
    );
}