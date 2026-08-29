// AGENTS.md fingerprint markers, mirroring EYE/_source/sub-function/agents-md.ts.
// Matching is per-line "contains", so a start marker carrying metadata
// (`<!-- [openboss]:start agent=opencode v=0.1.1 -->`) still matches this bare
// prefix. The web UI uses these to highlight the fingerprint block in the
// AGENTS.md preview.
export const AGENT_MD_START_MARKER = '<!-- [openboss]:start';
export const AGENT_MD_END_MARKER = '<!-- [openboss]:end';