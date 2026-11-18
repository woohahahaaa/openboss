// WorkBuddy/CodeBuddy HTTP adapter for the EYE package (host-specific file).
// Ported from _legacy/workbuddy/src/codebuddy.ts with one addition: message
// reading (listMessages/getLastMessage/getMessage) and resolveSessionTarget
// are now implemented by scanning the on-disk JSONL transcripts, so the
// get.user_message / get.agent_message capabilities are real, never faked.
//
// WorkBuddy ships a local control plane: `codebuddy --serve --port <N>`
// exposes `/api/v1/*` REST plus an SSE event stream per run. We drive it over
// HTTP from this external Node process; WorkBuddy has no in-process plugin
// API, so EYE runs as an MCP stdio child (Architecture.md §8).
//
// Sessions in WorkBuddy are "runs" — addressed by runId. There is no
// documented global session list endpoint, so listSessions walks the on-disk
// transcripts under ~/.workbuddy/projects/<project>/ (falling back to the
// legacy ~/.codebuddy/projects/), where each session is a <sessionId>.jsonl
// file. Every transcript line is a JSON event: messages carry `role`,
// `text`/`content` and `message_id`, which is what the message capabilities
// read.

import { readdir, readFile } from "node:fs/promises";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { NO_PROJECT, type OCStatus, type OCSession, type Part } from "./protocol.js";
import type { MessageView } from "./sub-function/contract.js";
import type { RawRunEvent } from "./events.js";
import { acpConnect, acpPrompt, acpSubscribe } from "./acp.js";
import { PLACEHOLDER_SESSION_ID } from "./session-id.js";

const GUI_BRIDGE_ENDPOINT = join(homedir(), ".workbuddy", "openboss-eye-bridge.json");

/** WorkBuddy's session DB. Its `sessions` table carries the title the app's
 *  own UI displays (custom_title 优先，其次 title) — including the fallback
 *  title (first user message) it writes when AI title generation times out,
 *  which never reaches the transcript. */
const SESSION_DB_PATH = join(homedir(), ".workbuddy", "workbuddy.db");

export interface HttpRun {
  id: string;
  status?: string;
  model?: string;
  parent_id?: string;
  created_at?: number;
  finished_at?: number;
  /** WorkBuddy includes the transcript path when a run is created/listed. */
  transcript_path?: string;
  /** Optional title for display. */
  title?: string;
}

export interface WorkBuddyAdapterOptions {
  /** Base URL of the cbc --serve control plane. Defaults to http://127.0.0.1:8321. */
  baseUrl?: string;
  /** Bearer token required by cbc --serve. Read from ~/.codebuddy/settings.json if absent. */
  authToken?: string;
  /** WorkBuddy stores sessions under ~/.workbuddy/projects/ (CodeBuddy CLI
   *  uses ~/.codebuddy/projects/). Both are scanned; override for tests. */
  projectsRoot?: string;
  /** Request timeout in ms. Defaults to 30s. */
  timeoutMs?: number;
  /** Fetch implementation — injectable for tests. */
  fetchImpl?: typeof fetch;
  /** Local WorkBuddy extension bridge endpoint file. */
  guiBridgeEndpoint?: string;
  /** WorkBuddy session DB path. Override for tests. */
  sessionDbPath?: string;
  /** Title lookup against the session DB — injectable for tests (the default
   *  reader uses node:sqlite, which Bun cannot import). */
  sessionTitleFromDb?: (id: string) => Promise<SessionDbTitle | undefined>;
  /** Soft-delete probe against the session DB — injectable for tests for the
   *  same reason. True means WorkBuddy deleted the session (deleted_at set). */
  sessionDeletedFromDb?: (id: string) => Promise<boolean>;
}

/**
 * Internal WorkBuddy session record: the wire OCSession plus lastActiveTime.
 * lastActiveTime (最后活跃/结束时间) is the session-discovery freshness score —
 * it is ONLY used inside this EYE (discoverActiveSessionsSince) and NEVER
 * crosses the wire to Center; opencode/chatgpt have no such field. Stripped in
 * get-session-info before the get.session_info ack.
 */
export interface SessionRecord extends OCSession {
  lastActiveTime?: number;
}

/** The two title columns of WorkBuddy's `sessions` table. `custom_title` is a
 *  user rename. `title` is the generated name — but WorkBuddy also parks the
 *  first user message there while naming is pending or after it fails, so a
 *  DB `title` is only a fallback, never proof of the real name. */
export interface SessionDbTitle {
  customTitle?: string;
  title?: string;
}

export interface WorkBuddyAdapter {
  listSessions(): Promise<SessionRecord[]>;
  getSession(id: string): Promise<SessionRecord | undefined>;
  getStatus(): Promise<OCStatus>;
  abortSession(id: string): Promise<boolean>;
  /** Find the model (provider/model) of the session's most recent user
   *  message, so a reminder can be answered by the same model the user was
   *  chatting with. Best-effort: undefined when the transcript cannot tell. */
  resolveSessionTarget(
    id: string,
  ): Promise<{ model: { providerID: string; modelID: string } } | undefined>;
  /** All message views from the session transcript, newest last. */
  listMessages(sessionID: string, limit?: number): Promise<MessageView[]>;
  /** Stable event id → original transcript timestamp (unix ms). Used by the
   *  EYE startup watermark and reconnect cursor; never exposed to Center. */
  eventTimeIndex(sessionID: string): Promise<Record<string, number>>;
  /** The most recent message with the given role, newest last. */
  getLastMessage(sessionID: string, role: "user" | "assistant"): Promise<MessageView | undefined>;
  /** A specific message by id, when it exists. */
  getMessage(sessionID: string, messageID: string): Promise<MessageView | undefined>;
  promptAsync(
    id: string,
    parts: Part[],
    opts?: {
      noReply?: boolean;
      model?: { provider: string; model: string };
    },
  ): Promise<boolean>;
  /** EYE-only: read raw SSE events for a run (consumed once). */
  streamRun(id: string, signal?: AbortSignal): Promise<AsyncIterable<string>>;
  /** EYE-only: report liveness to Center. */
  health(): Promise<boolean>;
}

/** Read the gateway password for cbc --serve. WorkBuddy injects it into the
 *  environment of every child process (CODEBUDDY_GATEWAY_PASSWORD), falling
 *  back to ~/.codebuddy/settings.json / ~/.workbuddy/settings.json — cbc
 *  --serve writes it there on first start.
 *
 *  When neither of those paths produces a password (the gateway may be
 *  configured as `gateway: {auth: "none"}` in settings.json), fall back to
 *  the bearer token the parent `codebuddy --serve` process carries inside
 *  its `--mcp-config` JSON. The same token authenticates ACP connect /acp
 *  requests, so it doubles as the gateway password for our purposes. Returns
 *  undefined when every source is empty. */
async function readStoredPassword(): Promise<string | undefined> {
  const fromEnv = process.env["CODEBUDDY_GATEWAY_PASSWORD"];
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv;
  const candidates = [
    join(homedir(), ".codebuddy", "settings.json"),
    join(homedir(), ".workbuddy", "settings.json"),
  ];
  for (const path of candidates) {
    try {
      const raw = await readFile(path, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const gateway = parsed.gateway as Record<string, unknown> | undefined;
      const password =
        stringOrUndefined(gateway?.password) ??
        stringOrUndefined(parsed.gatewayPassword) ??
        stringOrUndefined(parsed.password);
      if (password !== undefined) return password;
    } catch {
      // File missing or unreadable — try the next candidate.
    }
  }
  return await readBearerTokenFromParentCmdline();
}

/** Last-resort token recovery: parse the parent `codebuddy --serve` process's
 *  command line and pluck out the first `Bearer <token>` it sees inside the
 *  `--mcp-config` JSON. codebuddy generates this token for its in-process
 *  MCP client; the same token authenticates ACP requests, so it works as
 *  our gateway password. macOS / Linux only (ps -o command=). */
async function readBearerTokenFromParentCmdline(): Promise<string | undefined> {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    return undefined;
  }
  const { execFileSync } = await import("node:child_process");
  let ppid: number;
  try {
    ppid = process.ppid;
  } catch {
    return undefined;
  }
  let out: string;
  try {
    out = execFileSync("ps", ["-o", "command=", "-p", String(ppid)], {
      encoding: "utf8",
      timeout: 1000,
    });
  } catch {
    return undefined;
  }
  const match = out.match(/Bearer\s+([A-Za-z0-9_-]+)/);
  return match?.[1];
}

// discoverProjectsRoot picks the session transcript root: WorkBuddy stores
// sessions under ~/.workbuddy/projects/ while the CodeBuddy CLI uses
// ~/.codebuddy/projects/. Prefer the one that actually exists (WorkBuddy on
// this machine), falling back to the legacy CodeBuddy path so CLI-only users
// keep working.
function discoverProjectsRoot(): string {
  const workbuddy = join(homedir(), ".workbuddy", "projects");
  if (existsSync(workbuddy)) return workbuddy;
  return join(homedir(), ".codebuddy", "projects");
}

function stringOrUndefined(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

interface JsonShape {
  run?: HttpRun;
  runs?: HttpRun[];
  busy?: Record<string, unknown>;
  data?: unknown;
  ok?: boolean;
  password?: string;
}

export class HttpWorkBuddyAdapter implements WorkBuddyAdapter {
  private readonly baseUrl: string;
  private readonly projectsRoot: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly guiBridgeEndpoint: string;
  private readonly sessionDbPath: string;
  private readonly sessionTitleFromDb: (id: string) => Promise<SessionDbTitle | undefined>;
  private readonly sessionDeletedFromDb: (id: string) => Promise<boolean>;
  private authToken: string | undefined;
  private authTokenLoaded = false;

  constructor(opts: WorkBuddyAdapterOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "http://127.0.0.1:8321").replace(/\/+$/, "");
    this.projectsRoot = opts.projectsRoot ?? discoverProjectsRoot();
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.guiBridgeEndpoint = opts.guiBridgeEndpoint ?? GUI_BRIDGE_ENDPOINT;
    this.sessionDbPath = opts.sessionDbPath ?? SESSION_DB_PATH;
    this.sessionTitleFromDb = opts.sessionTitleFromDb ?? ((id) => readSessionTitleFromDb(this.sessionDbPath, id));
    this.sessionDeletedFromDb =
      opts.sessionDeletedFromDb ?? ((id) => readSessionDeletedFromDb(this.sessionDbPath, id));
    if (opts.authToken !== undefined && opts.authToken.length > 0) {
      this.authToken = opts.authToken;
      this.authTokenLoaded = true;
    }
  }

  /** Apply the auth header the way cbc --serve requires: the custom
   *  X-CodeBuddy-Request marker plus a Bearer token. Without both, the
   *  server returns 401 even on loopback. */
  private async authHeaders(): Promise<Record<string, string>> {
    if (!this.authTokenLoaded) {
      this.authToken = await readStoredPassword();
      this.authTokenLoaded = true;
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-CodeBuddy-Request": "1",
    };
    if (this.authToken !== undefined) {
      headers["Authorization"] = `Bearer ${this.authToken}`;
    }
    return headers;
  }

  private async request<T extends JsonShape>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const headers = await this.authHeaders();
    const init: RequestInit = {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal !== undefined ? { signal } : {}),
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    init.signal = signal ?? ctrl.signal;
    let resp: Response;
    try {
      resp = await this.fetchImpl(`${this.baseUrl}${path}`, init);
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) {
      const text = await safeText(resp);
      throw new Error(`cbc ${method} ${path} → ${resp.status}: ${text.slice(0, 500)}`);
    }
    if (resp.status === 204) return {} as T;
    const json = (await resp.json()) as T;
    return json;
  }

  async health(): Promise<boolean> {
    try {
      await this.request<{ ok?: boolean }>("GET", "/api/v1/health");
      return true;
    } catch {
      return false;
    }
  }

  async listSessions(): Promise<SessionRecord[]> {
    // WorkBuddy's HTTP API has no documented global session list. We walk the
    // on-disk transcript tree under ~/.workbuddy/projects/<project>/ — every
    // session is a <sessionId>.jsonl file there.
    const out: SessionRecord[] = [];
    let projects: string[];
    try {
      projects = await readdir(this.projectsRoot);
    } catch {
      return out;
    }
    for (const project of projects) {
      const dir = join(this.projectsRoot, project);
      let files: string[];
      try {
        files = await readdir(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".jsonl")) continue;
const id = file.slice(0, -".jsonl".length);
        // WorkBuddy's CLI leaves a stray empty workbuddy-session.jsonl behind;
        // it is a placeholder, never a session — surfacing it would create a
        // phantom row in Center.
        if (id === PLACEHOLDER_SESSION_ID) continue;
        const session = await readSessionFromTranscript(join(dir, file), id, project);
        if (session !== undefined) out.push(session);
      }
    }
    return out;
  }

  async getSession(id: string): Promise<SessionRecord | undefined> {
    // The placeholder is not a run: Center polling it must get a real
    // not-found (so a phantom row can be evicted), never a fabricated session.
    if (id === PLACEHOLDER_SESSION_ID) return undefined;
    // WorkBuddy deletes a session by setting sessions.deleted_at and leaves
    // both the transcript JSONL and (possibly) the run on the daemon behind,
    // so every path below would still answer "this session exists". Center's
    // watchdog then keeps polling ok, NotFoundStreak never reaches 3 and the
    // row sticks in the monitoring sheet. The DB flag is the only reliable
    // deleted signal, so it is checked before anything else can resolve.
    if (await this.lookupDbDeleted(id)) return undefined;
    try {
      const result = await this.request<{ run?: HttpRun; data?: HttpRun }>(
        "GET",
        `/api/v1/runs/${encodeURIComponent(id)}`,
      );
      const run = result.run ?? result.data;
      if (run === undefined) return undefined;
      // A malformed run (missing/inconsistent id) must never surface as a
      // session without an id: Center rejects it and the watchdog treats an
      // unanswerable query as not_found, marking a live session deleted.
      // Modern cbc --serve answers with a minimal {runId,active} payload (no
      // id field), so this is the routine path, not an error: fall back to
      // the on-disk transcript plus the session DB title.
      if (typeof run.id !== "string" || run.id === "" || run.id !== id) {
        return this.resolveSessionOffline(id);
      }
      const session = toOCSession(run);
      // Title priority: a user rename (custom_title) > the transcript's
      // ai-title record > whatever the control plane reports > the DB title.
      // The DB `title` and the control-plane title can both still be the
      // first-user-message placeholder, so they never outrank the real
      // ai-title: once WorkBuddy has named the session, nothing may fall back
      // to the placeholder (that fallback flapped the sheet title).
      const dbTitle = await this.lookupDbTitle(id);
      const transcript = await this.findSessionOnDisk(id);
      const title = dbTitle?.customTitle ?? transcript?.title ?? session.title ?? dbTitle?.title;
      return title === session.title ? session : { ...session, title };
    } catch (err) {
      if (isNotFound(err)) return undefined;
      // Fall through to the offline lookup when the server doesn't know this id.
      return this.resolveSessionOffline(id);
    }
  }

  /** Offline session resolve: transcript metadata enriched with the title
   *  WorkBuddy's own UI shows. Priority is a user rename (sessions.custom_title)
   *  > the transcript's ai-title record > the DB `title` (which doubles as the
   *  first-user-message placeholder while naming is pending or after it
   *  failed). The placeholder must never replace a real ai-title: that
   *  downgrade is what made the sheet title flap. */
  private async resolveSessionOffline(id: string): Promise<SessionRecord | undefined> {
    const transcript = await this.findSessionOnDisk(id);
    const dbTitle = await this.lookupDbTitle(id);
    const title = dbTitle?.customTitle ?? transcript?.title ?? dbTitle?.title;
    if (transcript === undefined) {
      return title === undefined ? undefined : { id, title, project: NO_PROJECT };
    }
    return title === transcript.title ? transcript : { ...transcript, title };
  }

  /** Best-effort DB title lookup: any failure (missing DB, locked DB, Bun or
   *  Node < 22.5 without node:sqlite) is an ordinary undefined. */
  private async lookupDbTitle(id: string): Promise<SessionDbTitle | undefined> {
    try {
      return await this.sessionTitleFromDb(id);
    } catch {
      return undefined;
    }
  }

  /** Best-effort soft-delete probe: any failure means "not deleted", so a
   *  broken DB lookup can never evict a live session by accident. */
  private async lookupDbDeleted(id: string): Promise<boolean> {
    try {
      return await this.sessionDeletedFromDb(id);
    } catch {
      return false;
    }
  }

  private async findSessionOnDisk(id: string): Promise<SessionRecord | undefined> {
    let projects: string[];
    try {
      projects = await readdir(this.projectsRoot);
    } catch {
      return undefined;
    }
    for (const project of projects) {
const candidate = join(this.projectsRoot, project, `${id}.jsonl`);
      const session = await readSessionFromTranscript(candidate, id, project);
      if (session !== undefined) return session;
    }
    return undefined;
  }

  private async readTranscriptLines(id: string): Promise<RawTranscriptLine[] | undefined> {
    let projects: string[];
    try {
      projects = await readdir(this.projectsRoot);
    } catch {
      return undefined;
    }
    for (const project of projects) {
      const candidate = join(this.projectsRoot, project, `${id}.jsonl`);
      const lines = await readTranscriptFile(candidate);
      if (lines !== undefined) return lines;
    }
    return undefined;
  }

  async getStatus(): Promise<OCStatus> {
    try {
      const result = await this.request<{ busy?: Record<string, unknown> }>(
        "GET",
        "/api/v1/daemon/status",
      );
      return { busy: result.busy ?? {} };
    } catch {
      // /api/v1/* may require a token we do not hold; fall back to the
      // unauthenticated health probe so Center still sees the agent alive.
      try {
        await this.request("GET", "/health");
        return { busy: {} };
      } catch {
        return {};
      }
    }
  }

  async abortSession(id: string): Promise<boolean> {
    try {
      await this.request("DELETE", `/api/v1/runs/${encodeURIComponent(id)}`);
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }

  /** Find the model (provider/model) of the session's most recent user
   *  message so a reminder is answered by the same model the user was
   *  chatting with instead of the server default. Best-effort: transcript
   *  models that are not "provider/model" strings yield undefined and the
   *  reminder falls back to the default model. */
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
    const lines = await this.readTranscriptLines(sessionID);
    if (lines === undefined) return [];
    const views: MessageView[] = [];
    for (const line of lines) {
      const view = toMessageView(line);
      if (view !== undefined) views.push(view);
    }
    const sliced = views.slice(-limit);
    return sliced;
  }

  async eventTimeIndex(sessionID: string): Promise<Record<string, number>> {
    const lines = await this.readTranscriptLines(sessionID);
    const out: Record<string, number> = {};
    if (lines === undefined) return out;
    for (const line of lines) {
      if (typeof line.timestamp !== "number" || !Number.isFinite(line.timestamp) || line.timestamp <= 0) continue;
      const timestamp = line.timestamp > 1e12 ? Math.floor(line.timestamp) : Math.floor(line.timestamp * 1000);
      const provider = line.providerData !== null && typeof line.providerData === "object"
        ? line.providerData as Record<string, unknown>
        : undefined;
      for (const id of [
        stringOrUndefined(line.id),
        stringOrUndefined(line.message_id),
        stringOrUndefined(line.callId),
        stringOrUndefined(provider?.messageId),
        stringOrUndefined(provider?.callId),
      ]) {
        if (id !== undefined) out[id] = timestamp;
      }
    }
    return out;
  }

  /** Transcript tail fallback: rescan the session's on-disk transcript and
   *  convert message/tool lines into the same legacy RawRunEvent JSON lines
   *  the ACP stream emits. Identity fields match the ACP path (message_id =
   *  providerData.messageId ?? id; toolCallId = callId), so both delivery
   *  paths yield identical EYE-level dedup keys and seenRunEvents swallows
   *  whichever arrives second — a message is never reported twice. Reasoning
   *  traces, snapshots and still-streaming lines are skipped (the ACP path
   *  drops them too). */
  async tailRunEvents(sessionID: string): Promise<string[]> {
    const lines = await this.readTranscriptLines(sessionID);
    if (lines === undefined) return [];
    const out: string[] = [];
    for (const line of lines) {
      const event = transcriptLineToRunEvent(line, sessionID);
      if (event !== undefined) out.push(JSON.stringify(event));
    }
    return out;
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
    const views = await this.listMessages(sessionID, 1000);
    for (let i = views.length - 1; i >= 0; i--) {
      const view = views[i];
      if (view !== undefined && view.id === messageID) return view;
    }
    return undefined;
  }

  async promptAsync(
    id: string,
    parts: Part[],
    opts?: { noReply?: boolean; model?: { provider: string; model: string } },
  ): Promise<boolean> {
    const text = parts
      .filter((p) => p.type === "text")
      .map((p) => p.text ?? "")
      .join("\n");
    if (text.length === 0) {
      throw new Error("boss: promptAsync only supports text parts");
    }
    if (await this.promptViaGuiBridge(id, text)) return true;
    // The gateway's POST /api/v1/runs route ignores source.conversation.id
    // whenever its GatewayAcpBridge holds a primarySession — every inbound
    // message is executed inside that one session, which produced "accepted"
    // phantom successes while the target conversation never saw the text.
    // ACP session/prompt addresses the session by id, so the prompt lands
    // in the exact conversation named here.
    const authToken = await this.ensureAuthToken();
    const sessionCwd = await transcriptCwd(this.projectsRoot, id);
    const conn = await acpConnect({
      baseUrl: await this.baseUrlForSession(id),
      authToken,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      ...(sessionCwd !== undefined ? { cwd: sessionCwd } : {}),
    });
    const result = await acpPrompt(conn, id, text);
    dumpPromptOutcome(id, "acp session/prompt accepted");
    void result;
    return true;
  }

  /** A direct ACP request persists the turn but cannot create the renderer's
   * optimistic user message. The resident extension bridge owns that native
   * GUI state through WorkBuddy's conversations.sendPrompt API. */
  private async promptViaGuiBridge(sessionId: string, text: string): Promise<boolean> {
    let bridge: { port?: unknown; token?: unknown };
    try {
      bridge = JSON.parse(await readFile(this.guiBridgeEndpoint, "utf8")) as { port?: unknown; token?: unknown };
    } catch {
      return false;
    }
    if (!Number.isInteger(bridge.port) || (bridge.port as number) < 1 || (bridge.port as number) > 65535 || typeof bridge.token !== "string" || bridge.token.length === 0) {
      throw new Error("WorkBuddy GUI bridge endpoint is invalid");
    }
    let response: Awaited<ReturnType<typeof this.fetchImpl>>;
    try {
      response = await this.fetchImpl(`http://127.0.0.1:${bridge.port}/prompt`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${bridge.token}`,
        },
        body: JSON.stringify({ sessionId, text }),
      });
    } catch {
      // 网络层异常（连接拒绝/超时）= 桥进程已不在：桥失效不代表无法注入，
      // 回退 promptAsync 的 ACP session/prompt 路径。桥活着但明确拒绝的
      // （!response.ok / accepted !== true / endpoint 文件非法）仍向上抛。
      return false;
    }
    if (!response.ok) {
      throw new Error(`WorkBuddy GUI bridge → ${response.status}: ${(await response.text()).slice(0, 500)}`);
    }
    const result = await response.json() as { accepted?: unknown };
    if (result.accepted !== true) throw new Error("WorkBuddy GUI bridge rejected the prompt");
    dumpPromptOutcome(sessionId, "native GUI bridge accepted");
    return true;
  }

  async streamRun(id: string, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    // WorkBuddy's `codebuddy --serve` migrated event transport from
    // `/api/v1/runs/:id/stream` (legacy SSE, removed) to ACP JSON-RPC
    // (`/api/v1/acp/connect` + `/api/v1/acp` with session/load). The SSE
    // payload shape is preserved by acpSubscribe — see ./acp.ts probe
    // findings for the wire-format mapping.
    const authToken = await this.ensureAuthToken();
    const conn = await acpConnect({
      baseUrl: await this.baseUrlForSession(id),
      authToken,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    });
    // replayBudgetMs: 0 disables the initial-replay suppression window.
    // That window was added to stop session/load history replays from
    // resetting Central's idle timer, but it also drops LIVE activity
    // arriving in the first seconds of a fresh MCP child — which is
    // exactly when a new WorkBuddy session's first message lands. With it
    // off (matching the proven-good behavior before the budget was added),
    // every message reaches Center promptly.
    return acpSubscribe(conn, id, { signal, replayBudgetMs: 0 });
  }

  private async ensureAuthToken(): Promise<string> {
    if (!this.authTokenLoaded) {
      this.authToken = await readStoredPassword();
      this.authTokenLoaded = true;
    }
    if (this.authToken === undefined || this.authToken.length === 0) {
      throw new Error("WorkBuddy gateway token missing (set CODEBUDDY_GATEWAY_PASSWORD or write ~/.workbuddy/settings.json)");
    }
    return this.authToken;
  }

  /** The MCP child is often hosted by WorkBuddy's shared no-session gateway,
   * while the actual conversation has its own prewarm listener. Match the
   * listener by the session transcript's cwd instead of using the first
   * codebuddy process found on the machine. */
  private async baseUrlForSession(sessionID: string): Promise<string> {
    const cwd = await transcriptCwd(this.projectsRoot, sessionID);
    if (cwd === undefined) return this.baseUrl;
    try {
      const processes = execFileSync("ps", ["-axo", "pid=,command="], {
        encoding: "utf8",
        timeout: 2000,
      });
      for (const line of processes.split("\n")) {
        const match = line.match(/^\s*(\d+)\s+(.*)$/s);
        if (match === null || !/codebuddy\b/.test(match[2])) continue;
        const pid = Number.parseInt(match[1], 10);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        const cwdOut = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
          encoding: "utf8",
          timeout: 1000,
        });
        if (!cwdOut.split("\n").some((entry) => entry === `n${cwd}`)) continue;
        const portOut = execFileSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN"], {
          encoding: "utf8",
          timeout: 1000,
        });
        const port = portOut.match(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/)?.[1];
        if (port !== undefined) return `http://127.0.0.1:${port}`;
      }
    } catch {
      // Fall back to the gateway selected at startup.
    }
    return this.baseUrl;
  }
}

/** One parsed line of a session transcript (defensive read). */
export interface RawTranscriptLine {
  type?: string;
  role?: string;
  text?: string;
  content?: string;
  message_id?: string;
  id?: string;
  model?: unknown;
  title?: string;
  parent_id?: string;
  parentID?: string;
  timestamp?: number;
  callId?: string;
  providerData?: unknown;
  [key: string]: unknown;
}

async function readTranscriptFile(path: string): Promise<RawTranscriptLine[] | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  const lines: RawTranscriptLine[] = [];
  for (const lineText of raw.split(/\r?\n/)) {
    if (lineText.length === 0) continue;
    try {
      const parsed = JSON.parse(lineText) as unknown;
      if (parsed !== null && typeof parsed === "object") {
        lines.push(parsed as RawTranscriptLine);
      }
    } catch {
      // Skip malformed lines — the transcript is append-only JSONL.
    }
  }
  return lines;
}

async function transcriptCwd(projectsRoot: string, sessionID: string): Promise<string | undefined> {
  let projects: string[];
  try {
    projects = await readdir(projectsRoot);
  } catch {
    return undefined;
  }
  for (const project of projects) {
    const lines = await readTranscriptFile(join(projectsRoot, project, `${sessionID}.jsonl`));
    if (lines === undefined) continue;
    for (const line of lines) {
      if (typeof line.cwd === "string" && line.cwd.length > 0) return line.cwd;
    }
  }
  return undefined;
}

/** Normalize one transcript line into the contract's MessageView, or
 *  undefined when the line is not a text message. */
function toMessageView(line: RawTranscriptLine): MessageView | undefined {
  const id = stringOrUndefined(line.message_id) ?? stringOrUndefined(line.id);
  if (id === undefined) return undefined;
  const role = messageRoleOf(line);
  if (role === undefined) return undefined;
  const text = stringOrUndefined(line.text) ?? stringOrUndefined(line.content) ?? "";
  const model = typeof line.model === "string" ? line.model : undefined;
  return {
    id,
    role,
    text,
    ...(model !== undefined && model.length > 0 ? { model } : {}),
  };
}

/** The message role from an event line, either from its `role` field or
 *  inferred from its `type` ("message.user" / "message.assistant"). */
function messageRoleOf(line: RawTranscriptLine): "user" | "assistant" | undefined {
  const role = stringOrUndefined(line.role);
  if (role === "user") return "user";
  if (role === "assistant") return "assistant";
  const type = stringOrUndefined(line.type);
  if (type === "message.user") return "user";
  if (type === "message.assistant") return "assistant";
  return undefined;
}

function splitModel(model: string): [string | undefined, string | undefined] {
  const slash = model.indexOf("/");
  if (slash < 0) return [undefined, undefined];
  return [model.slice(0, slash), model.slice(slash + 1)];
}

/** Convert one native transcript line into the legacy run-event shape
 *  handleStreamLine/classifyRunEvent consume, or undefined when the line
 *  carries no reportable activity (reasoning traces, snapshots, streaming
 *  messages, ai-title bookkeeping). Both the native shape (type "message" +
 *  role, content part array) and the legacy SSE shape (message.user /
 *  message.assistant / tool.completed) are accepted so older transcripts
 *  keep working. */
function transcriptLineToRunEvent(line: RawTranscriptLine, sessionID: string): RawRunEvent | undefined {
  const timestamp = typeof line.timestamp === "number" && Number.isFinite(line.timestamp) && line.timestamp > 0
    ? (line.timestamp > 1e12 ? Math.floor(line.timestamp) : Math.floor(line.timestamp * 1000))
    : undefined;
  const provider = line.providerData !== null && typeof line.providerData === "object"
    ? line.providerData as Record<string, unknown>
    : undefined;
  const messageId = stringOrUndefined(provider?.messageId) ?? stringOrUndefined(line.id);
  const type = stringOrUndefined(line.type);
  if (type === "message") {
    const role = messageRoleOf(line);
    if (role === undefined) return undefined;
    // A still-streaming assistant line is skipped; the completed one that
    // replaces it (same id) is reported once the status lands.
    if (role === "assistant" && stringOrUndefined(line.status) !== "completed") return undefined;
    return {
      type: role === "user" ? "message.user" : "message.assistant",
      role,
      run_id: sessionID,
      session_id: sessionID,
      ...(messageId !== undefined ? { message_id: messageId } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
      text: transcriptTextOf(line.content),
    };
  }
  if (type === "function_call_result") {
    const status = stringOrUndefined(line.status);
    if (status !== "completed" && status !== "failed" && status !== "cancelled") return undefined;
    const toolCallId = stringOrUndefined(line.callId) ?? stringOrUndefined(line.id);
    const event: RawRunEvent = {
      type: "tool.completed",
      run_id: sessionID,
      session_id: sessionID,
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
    };
    const name = stringOrUndefined(line.name);
    if (name !== undefined) event.tool = name;
    return event;
  }
  // Already-legacy lines (older transcripts): pass through unchanged.
  if (type === "message.user" || type === "message.assistant" || type === "tool.completed") {
    const role = messageRoleOf(line);
    return {
      type,
      ...(role !== undefined ? { role } : {}),
      run_id: sessionID,
      session_id: sessionID,
      ...(stringOrUndefined(line.message_id) !== undefined ? { message_id: stringOrUndefined(line.message_id) } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(stringOrUndefined(line.text) !== undefined ? { text: stringOrUndefined(line.text) } : {}),
      ...(line.tool !== undefined ? { tool: line.tool } : {}),
    };
  }
  return undefined;
}

/** Concatenate the text of a transcript content part array (input_text /
 *  output_text parts) — or a bare string. Unknown shapes yield "". */
function transcriptTextOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part === null || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if ((p.type === "input_text" || p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
      parts.push(p.text);
    }
  }
  return parts.join("\n");
}

async function safeText(resp: Response): Promise<string> {
  try {
    return await resp.text();
  } catch {
    return "";
  }
}

function isNotFound(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  if (typeof rec.message === "string" && /404/.test(rec.message)) return true;
  if (rec.response instanceof Response && rec.response.status === 404) return true;
  return false;
}

function toOCSession(run: HttpRun, project?: string): SessionRecord {
  const active = run.finished_at ?? run.created_at;
  return {
    id: run.id,
    title: run.title,
    parentID: run.parent_id,
    updatedAt: toEpochMs(active),
    lastActiveTime: active,
    model: run.model,
    // WorkBuddy stores sessions per-project (磁盘 ~/.workbuddy/projects/<p>/);
    // the HTTP API does not surface the project on a run, so the disk walk
    // supplies it. A session with no known project stays NO_PROJECT.
    project: project ?? NO_PROJECT,
  };
}

/** Normalize a host timestamp to epoch milliseconds for OCSession.updatedAt:
 *  WorkBuddy mixes unix seconds and milliseconds across fields, so anything
 *  above 1e12 is treated as ms and smaller values as seconds. Undefined for
 *  non-finite or non-positive input. */
function toEpochMs(v: number | undefined): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  return v > 1e12 ? Math.floor(v) : Math.floor(v * 1000);
}

/** Minimal shape of the node:sqlite surface we use. Kept local so nothing
 *  imports the module statically: readSessionTitleFromDb loads it with a
 *  variable dynamic specifier, which lets the bundle run on Bun / Node < 22.5
 *  (where node:sqlite is absent) with the lookup simply disabled. */
interface SessionDbStatement {
  get(...params: unknown[]): Record<string, unknown> | undefined;
}
interface SessionDb {
  prepare(sql: string): SessionDbStatement;
  close(): void;
}

/** One row of WorkBuddy's sessions table, projected for the two lookups
 *  below. Best-effort: missing DB, locked DB or missing node:sqlite all
 *  yield undefined. */
async function readSessionRowFromDb(
  dbPath: string,
  id: string,
): Promise<Record<string, unknown> | undefined> {
  let db: SessionDb | undefined;
  try {
    const spec = "node:sqlite";
    const mod = (await import(spec)) as {
      DatabaseSync?: new (path: string, opts?: { readOnly?: boolean }) => SessionDb;
    };
    if (typeof mod.DatabaseSync !== "function") return undefined;
    db = new mod.DatabaseSync(dbPath, { readOnly: true });
    return db.prepare("SELECT custom_title, title, deleted_at FROM sessions WHERE id = ?").get(id);
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Closing a best-effort reader must never surface.
    }
  }
}

/** Read the title columns WorkBuddy's own UI uses for a session: `custom_title`
 *  is the user rename, `title` is the generated name — or the first user
 *  message WorkBuddy parks there while naming is pending / after it failed.
 *  Both are returned separately so callers never mistake the placeholder for
 *  a real title. Best-effort: missing DB, locked DB or missing node:sqlite all
 *  yield undefined. */
async function readSessionTitleFromDb(dbPath: string, id: string): Promise<SessionDbTitle | undefined> {
  const row = await readSessionRowFromDb(dbPath, id);
  if (row === undefined) return undefined;
  const customTitle = stringOrUndefined(row["custom_title"]);
  const title = stringOrUndefined(row["title"]);
  if (customTitle === undefined && title === undefined) return undefined;
  return {
    ...(customTitle !== undefined ? { customTitle } : {}),
    ...(title !== undefined ? { title } : {}),
  };
}

/** True when WorkBuddy soft-deleted the session (`sessions.deleted_at` set).
 *  A delete only stamps that column: the transcript stays on disk and the
 *  session row stays queryable, which is exactly why the existence checks
 *  above cannot tell a deleted session from a live one. Best-effort like the
 *  title reader — an unreadable DB means "not deleted". */
async function readSessionDeletedFromDb(dbPath: string, id: string): Promise<boolean> {
  const row = await readSessionRowFromDb(dbPath, id);
  if (row === undefined) return false;
  const deletedAt = row["deleted_at"];
  return typeof deletedAt === "number" && deletedAt > 0;
}

/** Read the session-level metadata (title/model/parent) from a transcript. */
async function readSessionFromTranscript(
  path: string,
  id: string,
  project?: string,
): Promise<SessionRecord | undefined> {
  const lines = await readTranscriptFile(path);
  if (lines === undefined) return undefined;
  let title: string | undefined;
  let model: string | undefined;
  let parentID: string | undefined;
  let updated: number | undefined;
  for (const parsed of lines) {
    if (typeof parsed.timestamp === "number" && Number.isFinite(parsed.timestamp)) {
      updated = updated === undefined ? parsed.timestamp : Math.max(updated, parsed.timestamp);
    }
    if (title === undefined) {
      const t = stringOrUndefined(parsed.title);
      const aiTitle = stringOrUndefined(parsed.aiTitle);
      if (t !== undefined) title = t;
      else if (aiTitle !== undefined) title = aiTitle;
    }
    if (model === undefined) {
      if (typeof parsed.model === "string" && parsed.model.length > 0) model = parsed.model;
    }
    if (parentID === undefined) {
      const p = stringOrUndefined(parsed.parent_id) ?? stringOrUndefined(parsed.parentID);
      if (p !== undefined) parentID = p;
    }
  }
  return {
    id,
    title,
    parentID,
    updatedAt: toEpochMs(updated),
    model,
    lastActiveTime: updated,
    project: project ?? NO_PROJECT,
  };
}

// dumpPromptOutcome writes one line per injected prompt to the eye's diag
// log (~/.openboss/workbuddy-eye-diag.log) so delivery through the ACP
// session/prompt path can be confirmed on a live host.
function dumpPromptOutcome(sessionID: string, outcome: string): void {
  try {
    appendFileSync(
      join(homedir(), ".openboss", "workbuddy-eye-diag.log"),
      `${new Date().toISOString()} prompt resp session=${sessionID.slice(0, 12)} ${outcome}\n`,
    );
  } catch {
    // Diagnostics must never affect delivery.
  }
}
