export interface JsonToken {
    text: string;
    kind: 'key' | 'string' | 'number' | 'boolean' | 'null' | 'punct';
}

const TOKEN_RE =
    /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\],:]/g;

/**
 * Tokenise a JSON string into highlighted spans. Keys (string immediately
 * followed by ":") get their own kind so the caller can theme them
 * differently from string values.
 */
export function tokeniseJson(input: string): JsonToken[] {
    const out: JsonToken[] = [];
    let lastIndex = 0;
    let m: RegExpExecArray | null;
    TOKEN_RE.lastIndex = 0;
    while ((m = TOKEN_RE.exec(input)) !== null) {
        if (m.index > lastIndex) {
            out.push({ text: input.slice(lastIndex, m.index), kind: 'punct' });
        }
        const tok = m[0];
        let kind: JsonToken['kind'] = 'punct';
        if (tok === 'true' || tok === 'false') kind = 'boolean';
        else if (tok === 'null') kind = 'null';
        else if (/^-?\d/.test(tok)) kind = 'number';
        else if (tok.startsWith('"')) {
            const after = input.slice(m.index + tok.length).match(/^\s*:/) != null;
            kind = after ? 'key' : 'string';
        }
        out.push({ text: tok, kind });
        lastIndex = m.index + tok.length;
    }
    if (lastIndex < input.length) {
        out.push({ text: input.slice(lastIndex), kind: 'punct' });
    }
    return out;
}

/** Format an arbitrary JSON-shaped value as a 2-space indented string. */
export function formatJson(value: unknown): string {
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}