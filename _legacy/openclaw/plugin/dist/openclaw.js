// Thin adapter around the OpenClaw plugin runtime for the calls Central asks
// us to make. We talk to OpenClaw through the plugin `api.runtime` surface:
// session entries via `api.runtime.agent.session.*`, reminder injection by
// running an embedded agent turn on the target session, and abort via the
// harness run abort.
//
// OpenClaw sessions are addressed by `sessionKey` (e.g. `agent:main:direct:
// peer-xxx`). We treat that key as the OpenBoss `sessionID` — Central only ever
// handles it as an opaque string.
import { randomUUID } from "node:crypto";
import { abortAgentHarnessRun } from "openclaw/plugin-sdk/agent-harness-runtime";
/** Default agent id used when a session key does not carry one. */
const DEFAULT_AGENT_ID = "main";
export class OpenClawRuntimeAdapter {
    api;
    workspaceDir;
    constructor(api, workspaceDir) {
        this.api = api;
        this.workspaceDir = workspaceDir;
    }
    /** Parse the agentId out of a session key (`agent:<id>:...`), falling back
     *  to the runtime default. */
    agentIdFor(sessionKey) {
        if (sessionKey.startsWith("agent:")) {
            const rest = sessionKey.slice("agent:".length);
            const idx = rest.indexOf(":");
            if (idx > 0)
                return rest.slice(0, idx);
        }
        return this.defaultAgentId();
    }
    defaultAgentId() {
        const list = this.api.config.agents?.list;
        if (Array.isArray(list)) {
            const def = list.find((a) => a.default === true) ?? list[0];
            if (def !== undefined && typeof def.id === "string" && def.id.length > 0) {
                return def.id;
            }
        }
        return DEFAULT_AGENT_ID;
    }
    async listSessions() {
        const agentId = this.defaultAgentId();
        const storePath = this.sessionStorePath(agentId);
        const entries = this.api.runtime.agent.session.listSessionEntries({
            agentId,
            ...(storePath !== undefined ? { storePath } : {}),
        });
        const out = [];
        for (const { sessionKey, entry } of entries) {
            const id = sessionKey ?? entry?.sessionKey;
            if (typeof id !== "string" || id.length === 0)
                continue;
            out.push({
                id,
                title: titleFrom(entry),
                parentID: parentFrom(entry),
            });
        }
        return out;
    }
    async getSession(id) {
        const agentId = this.agentIdFor(id);
        const storePath = this.sessionStorePath(agentId);
        let entry;
        try {
            entry = this.api.runtime.agent.session.getSessionEntry({
                agentId,
                sessionKey: id,
                ...(storePath !== undefined ? { storePath } : {}),
            });
        }
        catch {
            return undefined;
        }
        if (entry === undefined || entry === null)
            return undefined;
        const rec = asRecord(entry);
        const provider = typeof rec?.modelProvider === "string" ? rec.modelProvider : undefined;
        const model = typeof rec?.model === "string" ? rec.model : undefined;
        return {
            id,
            title: titleFrom(entry),
            parentID: parentFrom(entry),
            model: provider !== undefined && model !== undefined ? `${provider}/${model}` : undefined,
        };
    }
    /** OpenClaw has no busy-session status endpoint equivalent; an empty
     *  status means "nothing known-busy", which is the safe default. */
    async getStatus() {
        return {};
    }
    /** Abort the embedded agent run currently admitted on this session, if
     *  any. Returns false when there is no run to abort (idle session). */
    async abortSession(id) {
        return abortAgentHarnessRun(id);
    }
    async resolveSessionTarget(_id) {
        return undefined;
    }
    /** Inject a reminder by running one embedded agent turn on the target
     *  session with the reminder text as its prompt. Mirrors the OpenCode
     *  bridge's promptAsync(noReply: false): the model sees the reminder and
     *  replies in-session. */
    async promptAsync(id, parts, opts) {
        const text = parts
            .filter((p) => p.type === "text" && typeof p.text === "string")
            .map((p) => p.text)
            .join("\n");
        if (text.length === 0) {
            throw new Error("boss: promptAsync only supports text parts");
        }
        const agentId = this.agentIdFor(id);
        // runEmbeddedAgent wants the internal session UUID as sessionId, not the
        // sessionKey (agent:main:...). Pass the full target so transcript routing
        // stays pinned to the right session.
        const target = this.lookupSession(agentId, id);
        if (target === undefined) {
            return false;
        }
        const result = await this.api.runtime.agent.runEmbeddedAgent({
            sessionId: target.sessionId,
            sessionKey: id,
            agentId,
            config: this.api.config,
            workspaceDir: this.workspaceDir,
            prompt: text,
            trigger: "manual",
            ...(target.provider !== undefined && target.model !== undefined
                ? { provider: target.provider, model: target.model }
                : {}),
            timeoutMs: this.api.runtime.agent.resolveAgentTimeoutMs({
                cfg: this.api.config,
            }),
            runId: opts?.runId ?? randomUUID(),
        });
        return result !== undefined && result !== null;
    }
    lookupSession(agentId, sessionKey) {
        try {
            const storePath = this.sessionStorePath(agentId);
            const entry = this.api.runtime.agent.session.getSessionEntry({
                agentId,
                sessionKey,
                ...(storePath !== undefined ? { storePath } : {}),
            });
            const rec = asRecord(entry);
            if (rec === undefined)
                return undefined;
            const sid = rec.sessionId;
            if (typeof sid !== "string" || sid.length === 0)
                return undefined;
            const provider = typeof rec.modelProvider === "string" ? rec.modelProvider : undefined;
            const model = typeof rec.model === "string" ? rec.model : undefined;
            return { sessionId: sid, provider, model };
        }
        catch {
            return undefined;
        }
    }
    /** Resolve the session store path the same way the OpenClaw gateway does
     *  internally. Gateway plugin runtimes do not default it reliably, and
     *  without it session reads come back empty. */
    sessionStorePath(agentId) {
        try {
            const cfg = asRecord(this.api.config);
            const session = asRecord(cfg?.session);
            const store = typeof session?.store === "string" ? session.store : undefined;
            const resolved = this.api.runtime.agent.session.resolveStorePath(store, {
                agentId,
                env: process.env,
            });
            return typeof resolved === "string" && resolved.length > 0 ? resolved : undefined;
        }
        catch {
            return undefined;
        }
    }
}
/** Narrow readers for the runtime session entry shape. Kept defensive: the
 *  entry type varies across OpenClaw versions, and we only need two fields. */
function asRecord(v) {
    if (v === null || typeof v !== "object")
        return undefined;
    return v;
}
function titleFrom(entry) {
    const rec = asRecord(entry);
    if (rec === undefined)
        return undefined;
    const title = rec.label ?? rec.title ?? rec.sessionName ?? rec.name;
    return typeof title === "string" && title.length > 0 ? title : undefined;
}
function parentFrom(entry) {
    const rec = asRecord(entry);
    if (rec === undefined)
        return undefined;
    const parent = rec.parentSessionKey ?? rec.parentId ?? rec.parentID;
    return typeof parent === "string" && parent.length > 0 ? parent : undefined;
}
