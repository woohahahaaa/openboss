// Thin wrapper around @opencode-ai/sdk for the calls EYE's sub-functions make.
// Ported from the legacy opencode bridge (removed) with one deliberate change:
// the get-session-info path enriches the session's model from its most recent
// user message (the behavior the legacy bridge's own test suite expects but
// its getSession doesn't yet provide). listSessions stays cheap (no per-session
// round trips) exactly like the plugin.
//
// The `throwOnError: true` flag is passed so a non-2xx response surfaces as a
// thrown Error the sub-functions convert into an error ActionResult.

import type { OpencodeClient } from "@opencode-ai/sdk/client";
import { NO_PROJECT } from "./protocol.js";
import type {
  OCStatus,
  OCSession,
  Part,
} from "./protocol.js";
import type { MessageView } from "./sub-function/contract.js";

export interface OpenCodeAdapter {
  listSessions(): Promise<OCSession[]>;
  getSession(id: string): Promise<OCSession | undefined>;
  getStatus(): Promise<OCStatus>;
  abortSession(id: string): Promise<boolean>;
  resolveSessionTarget(id: string): Promise<{ model: { providerID: string; modelID: string } } | undefined>;
  /** All message views, newest last. */
  listMessages(sessionID: string, limit?: number): Promise<MessageView[]>;
  /** The most recent message with the given role, newest last. */
  getLastMessage(sessionID: string, role: "user" | "assistant"): Promise<MessageView | undefined>;
  /** A specific message by id, when it exists. */
  getMessage(sessionID: string, messageID: string): Promise<MessageView | undefined>;
  promptAsync(
    id: string,
    parts: Part[],
    opts?: {
      noReply?: boolean;
      model?: { providerID: string; modelID: string };
    },
  ): Promise<boolean>;
  /** Human-readable name of this instance's project/workspace ("" when the
   *  host has no project concept). Stamped on this eye's own session events. */
  projectDisplayName(): string;
  /** Whether this instance owns the session (its own project matches this
   *  instance's). Only owners may report the session's project facts. */
  isSessionOwned(id: string): Promise<boolean>;
}

/** Concrete adapter backed by the OpenCode SDK client. */
export class SdkOpenCodeAdapter implements OpenCodeAdapter {
  private readonly client: OpencodeClient;
  private readonly directory: string;

  constructor(client: OpencodeClient, directory: string) {
    this.client = client;
    this.directory = directory;
  }

  /** Name derived from the pinned workspace directory (the legacy SDK client
   *  exposes no project object). */
  projectDisplayName(): string {
    return basenameOf(this.directory);
  }

  /** The legacy SDK client carries no project identity, so this adapter never
   *  claims session ownership: it never stamps a project name. */
  async isSessionOwned(): Promise<boolean> {
    return false;
  }

  private queryDir(): { directory?: string } {
    // Pin directory at the request boundary so a plugin running for a
    // specific workspace always hits that workspace's data, never an
    // unrelated server default.
    return { directory: this.directory };
  }

  async listSessions(): Promise<OCSession[]> {
    const result = await this.client.session.list({
      throwOnError: true,
      query: this.queryDir(),
    });
    const sessions = unwrap(result);
    if (!Array.isArray(sessions)) return [];
    return sessions.map((s) => withProject(toOCSession(s), this.directory));
  }

  async getSession(id: string): Promise<OCSession | undefined> {
    const session = await this.getSessionRaw(id);
    if (session === undefined) return undefined;
    // Enrich the model from the most recent user message so Center sees the
    // model the user was actually chatting with.
    const target = await this.resolveSessionTarget(id);
    if (target === undefined) return session;
    return { ...session, model: `${target.model.providerID}/${target.model.modelID}` };
  }

  private async getSessionRaw(id: string): Promise<OCSession | undefined> {
    try {
      const result = await this.client.session.get({
        throwOnError: true,
        path: { id },
        query: this.queryDir(),
      });
      const session = unwrap(result);
      if (session === undefined || session === null) return undefined;
      return withProject(toOCSession(session), this.directory);
    } catch (err) {
      // 404 → undefined; any other error bubbles so callers can decide.
      if (isNotFound(err)) return undefined;
      throw err;
    }
  }

  async getStatus(): Promise<OCStatus> {
    const result = await this.client.session.status({
      throwOnError: true,
      query: this.queryDir(),
    });
    const busy = unwrap(result);
    if (busy === null || busy === undefined) return {};
    return { busy: busy as Record<string, unknown> };
  }

  async abortSession(id: string): Promise<boolean> {
    try {
      const result = await this.client.session.abort({
        throwOnError: true,
        path: { id },
        query: this.queryDir(),
      });
      const ok = unwrap(result);
      return ok === true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }

  /** Find the model the session's most recent user message used, so a
   *  reminder is answered by the same model the user was chatting with
   *  instead of the server default. */
  async resolveSessionTarget(
    id: string,
  ): Promise<{ model: { providerID: string; modelID: string } } | undefined> {
    const messages = await this.listMessages(id, 100);
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message === undefined || message.role !== "user") continue;
      if (message.model === undefined || message.model === "") continue;
      const [providerID, modelID] = splitModel(message.model);
      if (providerID === undefined || modelID === undefined) continue;
      return { model: { providerID, modelID } };
    }
    return undefined;
  }

  async listMessages(sessionID: string, limit = 100): Promise<MessageView[]> {
    const result = await this.client.session.messages({
      throwOnError: true,
      path: { id: sessionID },
      query: { ...this.queryDir(), limit },
    });
    const messages = unwrap(result);
    if (!Array.isArray(messages)) return [];
    const views: MessageView[] = [];
    for (const m of messages) {
      const view = toMessageView(m);
      if (view !== undefined) views.push(view);
    }
    return views;
  }

  async getLastMessage(
    sessionID: string,
    role: "user" | "assistant",
  ): Promise<MessageView | undefined> {
    const views = await this.listMessages(sessionID, 100);
    for (let i = views.length - 1; i >= 0; i--) {
      const view = views[i];
      if (view !== undefined && view.role === role) return view;
    }
    return undefined;
  }

  async getMessage(sessionID: string, messageID: string): Promise<MessageView | undefined> {
    const views = await this.listMessages(sessionID, 100);
    for (let i = views.length - 1; i >= 0; i--) {
      const view = views[i];
      if (view !== undefined && view.id === messageID) return view;
    }
    return undefined;
  }

  async promptAsync(
    id: string,
    parts: Part[],
    opts?: { noReply?: boolean; model?: { providerID: string; modelID: string } },
  ): Promise<boolean> {
    // The SDK expects richer part shapes for promptAsync; we only support
    // text parts here. Anything else would need explicit conversion.
    const textParts: Array<{ type: "text"; text: string }> = [];
    for (const p of parts) {
      if (p.type !== "text") {
        throw new Error(`boss: promptAsync only supports text parts, got ${p.type}`);
      }
      textParts.push({ type: "text", text: p.text ?? "" });
    }
    const body = {
      parts: textParts,
      noReply: opts?.noReply ?? false,
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
    };
    const result = await this.client.session.promptAsync({
      throwOnError: true,
      path: { id },
      body,
      query: this.queryDir(),
    });
    // 204 → accepted. The wrapped object will have `data === undefined`.
    void unwrap(result);
    return true;
  }
}

/** Narrow helper for reading nested records from untyped SDK responses. */
function asRecord(v: unknown): Record<string, unknown> | undefined {
  if (v === null || typeof v !== "object") return undefined;
  return v as Record<string, unknown>;
}

/** Pull the underlying payload out of the SDK's `{ data, request, response }`
 *  wrapper that "fields" response style returns when throwOnError is true. */
function unwrap(result: unknown): unknown {
  if (result === null || typeof result !== "object") return result;
  const rec = result as Record<string, unknown>;
  return rec.data;
}

/** Narrow the SDK Session type to the small subset our protocol exposes.
 *  V2 session payloads carry the id as `sessionID` and the model as an object
 *  `{ providerID, id }`; V1 uses `id`/`model` (string). */
function toOCSession(s: unknown): OCSession {
  const obj = asRecord(s) ?? {};
  const time = asRecord(obj.time);
  return {
    id: String(obj.id ?? obj.sessionID ?? ""),
    title: typeof obj.title === "string" ? obj.title : undefined,
    parentID: typeof obj.parentID === "string" ? obj.parentID : undefined,
    archived:
      time !== undefined && "archived" in time
        ? (time.archived as number)
        : undefined,
    updatedAt: typeof time?.updated === "number" ? time.updated : undefined,
    model: sessionModel(obj.model),
  };
}

/** Normalize a session's model to "providerID/modelID". V1 sends a string;
 *  V2 sends an object `{ providerID, id }`. */
function sessionModel(model: unknown): string | undefined {
  if (typeof model === "string") return model;
  const obj = asRecord(model);
  if (obj === undefined) return undefined;
  const providerID = stringOf(obj.providerID);
  const modelID = stringOf(obj.modelID) ?? stringOf(obj.id);
  if (providerID === undefined || modelID === undefined) return undefined;
  return `${providerID}/${modelID}`;
}

/** Pin a session to its host project/workspace so Center routes oc.session.get
 *  polls to this exact eye; a session with no project stays NO_PROJECT ("-1")
 *  and can never be claimed by a foreign workspace. `projectName` is the
 *  human-readable name Center shows beside the opaque project key: the caller
 *  passes the host's own project name when it has one, otherwise the basename
 *  of the project path is used. Callers must pass the SESSION's own directory
 *  as `project`, never the answering instance's (see pinProject). */
function withProject(
  session: OCSession,
  project: string | undefined,
  projectName?: string,
): OCSession {
  let name = projectName?.trim() ?? "";
  if (name === "" && project !== undefined && project !== "" && project !== NO_PROJECT) {
    name = basenameOf(project);
  }
  return {
    ...session,
    project: project || NO_PROJECT,
    ...(name !== "" ? { projectName: name } : {}),
  };
}

/** The session's OWN host directory from its raw host record ("" when the host
 *  exposes none). This is the session's own fact: one opencode process can
 *  serve several project slots and any slot may answer a poll, so the
 *  answering instance's directory is never a substitute when the record
 *  carries the session's own. Two runtime shapes are accepted: the SDK
 *  Session's top-level `directory` and opencode 2.x's `location.directory`. */
export function sessionDirectoryOf(raw: unknown): string {
  const rec = asRecord(raw);
  if (rec === undefined) return "";
  const direct = stringOf(rec.directory);
  if (direct !== undefined) return direct;
  return stringOf(asRecord(rec.location)?.directory) ?? "";
}

/** The session's OWN host project id from its raw host record ("" when the
 *  host exposes none). Compared against this instance's project id to tell an
 *  owned session from a sibling slot's before stamping a project name. */
export function sessionProjectIDOf(raw: unknown): string {
  return stringOf(asRecord(raw)?.projectID) ?? "";
}

/** The host's human-readable project name: opencode's own project name when it
 *  exposes one, else the basename of the project root / workspace directory.
 *  Exported so the event hook can stamp the same name on every event envelope. */
export function projectNameOf(loc: V2CtxLike["location"]): string {
  const project = loc?.project;
  const named = project?.name;
  if (typeof named === "string" && named.trim() !== "") return named.trim();
  return basenameOf(project?.worktree ?? project?.directory ?? loc?.directory ?? "");
}

/** Last path segment of a path, tolerating both "/" and "\" separators. */
function basenameOf(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}

/** Normalize one SDK message into the contract's MessageView.
 *
 *  Two wire shapes reach here:
 *   - V1: `{ info: { id, role, model? }, parts?: [...] }`.
 *   - V2: flat `{ id, type, text?, content?, model? }` where the role
 *     lives in `type`, user text is at the top level, assistant text is the
 *     first `content[]` entry of type "text", and the model is an object
 *     `{ providerID, id }`. V2 also emits system/idle records; those decode to
 *     no role and are dropped. */
function toMessageView(m: unknown): MessageView | undefined {
  const obj = asRecord(m);
  if (obj === undefined) return undefined;
  const info = asRecord(obj.info);
  const id = stringOf(info?.id) ?? stringOf(obj.id);
  if (id === undefined) return undefined;
  const rawRole = info?.role ?? obj.type;
  const role =
    rawRole === "user" ? ("user" as const) : rawRole === "assistant" ? ("assistant" as const) : undefined;
  if (role === undefined) return undefined;
  const texts = messageParts(obj);
  const model = messageModel(info, obj);
  return {
    id,
    role,
    text: texts,
    ...(model !== undefined ? { model } : {}),
  };
}

/** First text part of a message. V1 keeps text parts in `parts`; V2 puts user
 *  text at the top level and assistant text in `content[]`. */
function messageParts(obj: Record<string, unknown>): string {
  const rawParts = Array.isArray(obj.parts) ? obj.parts : Array.isArray(obj.content) ? obj.content : undefined;
  if (rawParts !== undefined) {
    for (const p of rawParts) {
      const pr = asRecord(p);
      if (pr?.type === "text" && typeof pr.text === "string") return pr.text;
    }
  }
  return typeof obj.text === "string" ? obj.text : "";
}

/** Normalize a message's model to "providerID/modelID". V1's `info.model` is
 *  a string or `{ providerID, modelID }`; V2's top-level `model` is
 *  `{ providerID, id }`. */
function messageModel(
  info: Record<string, unknown> | undefined,
  obj: Record<string, unknown>,
): string | undefined {
  const infoModel = info?.model;
  if (typeof infoModel === "string" && infoModel.length > 0) return infoModel;
  const infoModelObj = asRecord(infoModel);
  if (infoModelObj !== undefined) {
    const providerID = stringOf(infoModelObj.providerID);
    const modelID = stringOf(infoModelObj.modelID);
    if (providerID !== undefined && modelID !== undefined) return `${providerID}/${modelID}`;
  }
  const modelObj = asRecord(obj.model);
  if (modelObj !== undefined) {
    const providerID = stringOf(modelObj.providerID);
    const modelID = stringOf(modelObj.modelID) ?? stringOf(modelObj.id);
    if (providerID !== undefined && modelID !== undefined) return `${providerID}/${modelID}`;
  }
  return undefined;
}

function splitModel(model: string): [string | undefined, string | undefined] {
  const slash = model.indexOf("/");
  if (slash < 0) return [undefined, undefined];
  return [model.slice(0, slash), model.slice(slash + 1)];
}

function stringOf(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function isNotFound(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  if (typeof rec.name === "string" && rec.name.toLowerCase().includes("notfound"))
    return true;
  if (rec.response instanceof Response && rec.response.status === 404)
    return true;
  if (typeof rec.status === "number" && rec.status === 404) return true;
  return false;
}

// ---------------------------------------------------------------------------
// OpenCode V2 host adapter.
//
// OpenCode 2 replaced the V1 plugin API: a plugin no longer receives a
// separate `client`; the plugin context (`ctx`) is both the OpenCode client
// and the extension API (EYE/_Design Doc/Architecture.md §4.1). This adapter
// wraps the ctx calls the EYE's sub-functions need and keeps the same
// OpenCodeAdapter surface, so nothing above this boundary changes.
//
// V2's session domain is thinner than V1's HTTP client (it exposes no session
// list/messages/status methods), so the adapter also keeps a registry fed by
// the public event stream: session.* upserts entries, session.status tracks
// the busy set. listSessions prefers a real ctx method when the host has one
// and otherwise serves that registry.
// ---------------------------------------------------------------------------

/** Narrow local view of the V2 plugin context — only the pieces the EYE uses. */
export interface V2CtxLike {
  session?: {
    get?(input: { sessionID: string }): Promise<unknown>;
    context?(input: { sessionID: string }): Promise<unknown>;
    prompt?(input: Record<string, unknown>): Promise<unknown>;
    interrupt?(input: { sessionID: string; continue?: boolean }): Promise<unknown>;
    /** Present on some hosts; not part of the documented V2 session domain. */
    list?(input?: Record<string, unknown>): Promise<unknown>;
  };
  location?: {
    directory?: string;
    workspaceID?: string;
    project?: { id?: string; directory?: string; canonical?: string; worktree?: string; name?: string };
  };
  /** Tool-registration surface (host-dependent): `transform` hands the plugin
   *  an editor whose `add` registers one tool definition. */
  tool?: {
    transform(edit: (api: {
      add(tool: {
        name: string;
        description: string;
        input: Record<string, unknown>;
        options?: { codemode?: boolean };
        execute(rawArgs: unknown, toolCtx: unknown): Promise<{ content: string }>;
      }): void;
    }) => void): void | Promise<void>;
  };
  /** Agent-registration surface (host-dependent): `transform` hands the plugin
   *  an editor whose `update` rewrites one agent definition. Used to append the
   *  boss allow rule so permission-filtered subagents (explore) keep the tool. */
  agent?: {
    transform(edit: (api: {
      list(): ReadonlyArray<{ id: string }>;
      update(
        id: string,
        update: (agent: { permissions: Array<{ action: string; resource: string; effect: string }> }) => void,
      ): void;
    }) => void): void | Promise<void>;
  };
  /** Public event stream (host-dependent): `subscribe` yields raw events until
   *  the supplied signal aborts. */
  event?: {
    subscribe(input: { signal: AbortSignal }): AsyncIterable<unknown> | undefined;
  };
}

/** Unwrap either a bare payload or the `{ data }` client-response wrapper. */
function unwrapData(v: unknown): unknown {
  if (v !== null && typeof v === "object" && "data" in (v as Record<string, unknown>)) {
    return (v as Record<string, unknown>).data;
  }
  return v;
}

/** V2 plugin-context-backed adapter. */
export class CtxOpenCodeAdapter implements OpenCodeAdapter {
  private readonly ctx: V2CtxLike;
  private readonly directory: string;
  private readonly projectName: string;
  private readonly sessions = new Map<string, OCSession>();
  private readonly busy = new Set<string>();
  /** sessionID → the session's own host project id (from session events), used
   *  to tell apart sessions this plugin instance owns from foreign-workspace
   *  sessions the host broadcasts to every instance. */
  private readonly sessionProject = new Map<string, string>();

  constructor(ctx: V2CtxLike, directory: string) {
    this.ctx = ctx;
    this.directory = directory;
    this.projectName = projectNameOf(ctx.location);
  }

  /** Human-readable name of this instance's project ("" for a host without a
   *  project concept). Stamped on this eye's own session events. */
  projectDisplayName(): string {
    return this.projectName;
  }

  /** This instance's opencode project id ("" when the host exposes none). */
  private ownProjectID(): string {
    const id = this.ctx.location?.project?.id;
    return typeof id === "string" ? id : "";
  }

  /** Directories this instance legitimately owns: its loaded directory and its
   *  project worktree (when the host exposes one). Used only for records that
   *  carry no project id of their own. */
  private ownDirectories(): string[] {
    const dirs: string[] = [];
    if (this.directory !== "") dirs.push(this.directory);
    const worktree = this.ctx.location?.project?.worktree;
    if (typeof worktree === "string" && worktree !== "" && worktree !== this.directory) {
      dirs.push(worktree);
    }
    return dirs;
  }

  /** Pin a session to its OWN host directory: the project key and the display
   *  name must follow the session, never the answering eye slot. This
   *  instance's own project name is authoritative only for sessions that
   *  really belong to it (their own project id matches, or — for records
   *  without one — they live in this instance's directory/worktree); a sibling
   *  slot's session is named from its own directory instead, so a same-process
   *  fallback answer can never relabel it with another project's name. A record
   *  without its own directory (legacy host) keeps the old behaviour: the
   *  instance directory and its project name. */
  private pinProject(session: OCSession, ownDirectory: string, ownProjectID: string): OCSession {
    if (ownDirectory === "") return withProject(session, this.directory, this.projectName);
    const owned =
      ownProjectID !== "" ? ownProjectID === this.ownProjectID() : this.ownDirectories().includes(ownDirectory);
    return withProject(session, ownDirectory, owned ? this.projectName : undefined);
  }

  /** Whether this plugin instance owns the session: the session's own host
   *  project id equals this instance's project. The host broadcasts every
   *  session's events to every plugin instance, so only the owning instance
   *  may report the session's project facts. Unknown → false. */
  async isSessionOwned(id: string): Promise<boolean> {
    const own = this.ownProjectID();
    if (own === "" || id === "") return false;
    try {
      const res = unwrapData(await this.ctx.session?.get?.({ sessionID: id }));
      const projectID = asRecord(res) !== undefined ? stringOf(asRecord(res)?.projectID) : undefined;
      if (projectID !== undefined) return projectID === own;
    } catch {
      // fall through to the event-captured registry
    }
    const cached = this.sessionProject.get(id);
    return cached !== undefined && cached === own;
  }

  /** Feed one raw event from `ctx.event.subscribe()` so the registry stays
   *  current on hosts whose session domain has no list method. */
  noteEvent(raw: unknown): void {
    const rec = asRecord(raw);
    if (rec === undefined) return;
    const type = typeof rec.type === "string" ? rec.type : "";
    // V1 events wrap their payload in `properties` (sometimes nested under
    // `info`); V2 public events carry it raw under `data`.
    const props = (asRecord(rec.properties) ?? asRecord(rec.data) ?? rec) as Record<string, unknown>;
    const info = asRecord(props.info);
    const sessionID = stringOf(props.sessionID) ?? stringOf(info?.id);
    if (sessionID === undefined) return;
    switch (type) {
      case "session.deleted":
        this.sessions.delete(sessionID);
        this.busy.delete(sessionID);
        return;
      case "session.created":
      case "session.updated": {
        const data = info ?? props;
        const mapped = this.pinProject(
          toOCSession(data),
          sessionDirectoryOf(data),
          sessionProjectIDOf(data),
        );
        if (mapped.id !== "") {
          this.sessions.set(mapped.id, mapped);
          const projectID = sessionProjectIDOf(data);
          if (projectID !== "") this.sessionProject.set(mapped.id, projectID);
        }
        return;
      }
      case "session.idle":
        this.busy.delete(sessionID);
        return;
      case "session.status": {
        const kind = stringOf(asRecord(props.status)?.type);
        if (kind === undefined || kind === "idle") this.busy.delete(sessionID);
        else this.busy.add(sessionID);
        return;
      }
      default:
        return;
    }
  }

  async listSessions(): Promise<OCSession[]> {
    const list = this.ctx.session?.list;
    if (typeof list === "function") {
      try {
        const res = unwrapData(await list.call(this.ctx.session, { directory: this.directory }));
        if (Array.isArray(res) && res.length > 0) {
          return res.map((s) =>
            this.pinProject(toOCSession(s), sessionDirectoryOf(s), sessionProjectIDOf(s)),
          );
        }
      } catch {
        // Fall through to the registry: a host without a list method, or one
        // that rejects the query, must not break Center's session poll.
      }
    }
    return [...this.sessions.values()];
  }

  async getSession(id: string): Promise<OCSession | undefined> {
    let session: OCSession | undefined;
    try {
      const res = unwrapData(await this.ctx.session?.get?.({ sessionID: id }));
      if (res !== undefined && res !== null) {
        session = this.pinProject(
          toOCSession(res),
          sessionDirectoryOf(res),
          sessionProjectIDOf(res),
        );
      }
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    if (session === undefined) session = this.sessions.get(id);
    if (session === undefined) return undefined;
    // V2 sessions already carry their own model; skip the message scan then.
    // V1 sessions have no model on the session object, so enrich from the most
    // recent user message like the SdkOpenCodeAdapter does.
    if (session.model !== undefined && session.model !== "") return session;
    const target = await this.resolveSessionTarget(id);
    if (target === undefined) return session;
    return { ...session, model: `${target.model.providerID}/${target.model.modelID}` };
  }

  async getStatus(): Promise<OCStatus> {
    const busy: Record<string, unknown> = {};
    for (const id of this.busy) busy[id] = true;
    return { busy };
  }

  async abortSession(id: string): Promise<boolean> {
    const interrupt = this.ctx.session?.interrupt;
    if (typeof interrupt !== "function") return false;
    try {
      await interrupt.call(this.ctx.session, { sessionID: id, continue: false });
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }

  async resolveSessionTarget(
    id: string,
  ): Promise<{ model: { providerID: string; modelID: string } } | undefined> {
    const messages = await this.listMessages(id, 100);
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message === undefined || message.role !== "user") continue;
      if (message.model === undefined || message.model === "") continue;
      const [providerID, modelID] = splitModel(message.model);
      if (providerID === undefined || modelID === undefined) continue;
      return { model: { providerID, modelID } };
    }
    // V2 fallback: opencode ≥ 2.0 user messages carry no model, but the
    // session object does. Read it directly so a reminder is still answered
    // by the user's model.
    try {
      const res = unwrapData(await this.ctx.session?.get?.({ sessionID: id }));
      const rec = asRecord(res);
      const model = rec === undefined ? undefined : sessionModel(rec.model);
      if (model === undefined) return undefined;
      const [providerID, modelID] = splitModel(model);
      if (providerID === undefined || modelID === undefined) return undefined;
      return { model: { providerID, modelID } };
    } catch (err) {
      if (!isNotFound(err)) throw err;
      return undefined;
    }
  }

  async listMessages(sessionID: string, limit = 100): Promise<MessageView[]> {
    let raw: unknown;
    try {
      raw = unwrapData(await this.ctx.session?.context?.({ sessionID }));
    } catch (err) {
      if (isNotFound(err)) return [];
      throw err;
    }
    if (!Array.isArray(raw)) return [];
    const views: MessageView[] = [];
    for (const m of raw) {
      const view = toMessageView(m);
      if (view !== undefined) views.push(view);
    }
    return views.slice(-limit);
  }

  async getLastMessage(
    sessionID: string,
    role: "user" | "assistant",
  ): Promise<MessageView | undefined> {
    const views = await this.listMessages(sessionID, 100);
    for (let i = views.length - 1; i >= 0; i--) {
      const view = views[i];
      if (view !== undefined && view.role === role) return view;
    }
    return undefined;
  }

  async getMessage(sessionID: string, messageID: string): Promise<MessageView | undefined> {
    const views = await this.listMessages(sessionID, 100);
    for (let i = views.length - 1; i >= 0; i--) {
      const view = views[i];
      if (view !== undefined && view.id === messageID) return view;
    }
    return undefined;
  }

  async promptAsync(
    id: string,
    parts: Part[],
    opts?: { noReply?: boolean; model?: { providerID: string; modelID: string } },
  ): Promise<boolean> {
    const texts: string[] = [];
    for (const p of parts) {
      if (p.type !== "text") {
        throw new Error(`boss: promptAsync only supports text parts, got ${p.type}`);
      }
      texts.push(p.text ?? "");
    }
    const input: Record<string, unknown> = {
      sessionID: id,
      text: texts.join("\n"),
      // Steer instead of queue: inject into the in-flight turn so the
      // reminder is seen immediately. Queue made reminders wait for the
      // current (possibly hours-long) turn to finish — by the time they
      // landed the nudge was stale (2026-09-29 incident: 2~3h-late
      // deliveries).
      delivery: "steer",
    };
    if (opts?.model !== undefined) {
      input.model = { providerID: opts.model.providerID, id: opts.model.modelID };
    }
    await this.ctx.session?.prompt?.(input);
    return true;
  }
}
