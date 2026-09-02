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

import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { OCStatus, OCSession, Part } from "./protocol.js";
import type { MessageView } from "./sub-function/contract.js";
import { acpConnect, acpSubscribe } from "./acp.js";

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
}

export interface WorkBuddyAdapter {
  listSessions(): Promise<OCSession[]>;
  getSession(id: string): Promise<OCSession | undefined>;
  getStatus(): Promise<OCStatus>;
  abortSession(id: string): Promise<boolean>;
  /** Find the model (provider/model) of the session's most recent user
   *  message, so a reminder can be answered by the same model the user was
   *  chatting with. Best-effort: undefined when the transcript cannot tell. */
  resolveSessionTarget(
    id: string,
  ): Promise<{ model: { providerID: string; modelID: string }; agent?: string } | undefined>;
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
      agent?: string;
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
  private authToken: string | undefined;
  private authTokenLoaded = false;

  constructor(opts: WorkBuddyAdapterOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "http://127.0.0.1:8321").replace(/\/+$/, "");
    this.projectsRoot = opts.projectsRoot ?? discoverProjectsRoot();
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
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

  async listSessions(): Promise<OCSession[]> {
    // WorkBuddy's HTTP API has no documented global session list. We walk the
    // on-disk transcript tree under ~/.workbuddy/projects/<project>/ — every
    // session is a <sessionId>.jsonl file there.
    const out: OCSession[] = [];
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
        const session = await readSessionFromTranscript(join(dir, file), id);
        if (session !== undefined) out.push(session);
      }
    }
    return out;
  }

  async getSession(id: string): Promise<OCSession | undefined> {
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
      // Fall back to the on-disk transcript instead.
      if (typeof run.id !== "string" || run.id === "" || run.id !== id) {
        return this.findSessionOnDisk(id);
      }
      return toOCSession(run);
    } catch (err) {
      if (isNotFound(err)) return undefined;
      // Fall through to disk lookup when the server doesn't know this id.
      return this.findSessionOnDisk(id);
    }
  }

  private async findSessionOnDisk(id: string): Promise<OCSession | undefined> {
    let projects: string[];
    try {
      projects = await readdir(this.projectsRoot);
    } catch {
      return undefined;
    }
    for (const project of projects) {
      const candidate = join(this.projectsRoot, project, `${id}.jsonl`);
      const session = await readSessionFromTranscript(candidate, id);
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
  ): Promise<{ model: { providerID: string; modelID: string }; agent?: string } | undefined> {
    const messages = await this.listMessages(id, 100);
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message === undefined || message.role !== "user") continue;
      if (message.model === undefined || message.model === "") continue;
      const [providerID, modelID] = splitModel(message.model);
      if (providerID === undefined || modelID === undefined) continue;
      return {
        model: { providerID, modelID },
        ...(message.agent !== undefined ? { agent: message.agent } : {}),
      };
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
    opts?: { noReply?: boolean; model?: { provider: string; model: string }; agent?: string },
  ): Promise<boolean> {
    const text = parts
      .filter((p) => p.type === "text")
      .map((p) => p.text ?? "")
      .join("\n");
    if (text.length === 0) {
      throw new Error("boss: promptAsync only supports text parts");
    }
    // WorkBuddy's serve API has no per-run follow-up route; the documented
    // way to inject a message is POST /api/v1/runs with the Gateway Protocol
    // inbound envelope, tying the new run to the target conversation.
    const messageID = randomUUID();
    const result = await this.request<Record<string, unknown>>(
      "POST",
      `/api/v1/runs`,
      {
        id: messageID,
        type: "message",
        source: {
          platform: "generic",
          sender: { id: "boss", name: "OpenBoss" },
          conversation: { id, type: "direct" },
        },
        payload: { text },
      },
    );
    // The gateway returns 2xx even when it silently drops the run (skipRun
    // when the session is busy or its host has exited). Dump the body so the
    // exact silent-drop marker can be confirmed, then reject the known ones
    // so Center sees a real failure instead of a phantom "sent".
    dumpRunsResponse(id, messageID, result);
    const dropReason = detectSilentDrop(result);
    if (dropReason !== undefined) {
      throw new Error(`workbuddy 网关接受了请求但未投递运行：${dropReason}（会话可能忙或宿主已退出）`);
    }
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
      baseUrl: this.baseUrl,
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

function toOCSession(run: HttpRun): OCSession {
  return {
    id: run.id,
    title: run.title,
    parentID: run.parent_id,
    time:
      run.created_at !== undefined || run.finished_at !== undefined
        ? {
            created: run.created_at,
            updated: run.finished_at,
          }
        : undefined,
    model: run.model,
  };
}

/** Read the session-level metadata (title/model/parent) from a transcript. */
async function readSessionFromTranscript(
  path: string,
  id: string,
): Promise<OCSession | undefined> {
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
      if (t !== undefined) title = t;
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
    model,
    time: updated !== undefined ? { updated } : undefined,
  };
}

// dumpRunsResponse writes the POST /api/v1/runs response body to the eye's
// diag log so the exact silent-drop marker can be confirmed on a live host.
function dumpRunsResponse(sessionID: string, messageID: string, result: unknown): void {
  try {
    const line = `runs POST resp session=${sessionID.slice(0, 12)} msg=${messageID.slice(0, 8)} body=${JSON.stringify(result)}`;
    const { appendFileSync } = require("node:fs");
    const { join } = require("node:path");
    const { homedir } = require("node:os");
    appendFileSync(join(homedir(), ".openboss", "workbuddy-eye-diag.log"), `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

// detectSilentDrop inspects the POST /api/v1/runs response body for markers
// indicating the gateway accepted but did NOT execute the run (skipRun when
// the session is busy or its agent host has exited). Returns the reason or
// undefined when the response looks like a genuine delivery.
function detectSilentDrop(result: unknown): string | undefined {
  if (result === null || typeof result !== "object") return undefined;
  const r = result as Record<string, unknown>;
  // Common envelope: { ok/run/task } wrapping a status field.
  const inner = (r.run ?? r.task ?? r.data ?? r) as Record<string, unknown>;
  for (const key of ["skipRun", "skipped", "dropped", "ignored"]) {
    if (inner[key] === true || inner[key] === "true") return `${key}=true`;
  }
  const status = typeof inner.status === "string" ? inner.status : "";
  if (["skipped", "dropped", "ignored", "rejected", "not_found"].includes(status)) {
    return `status=${status}`;
  }
  const err = (r.error ?? inner.error) as Record<string, unknown> | undefined;
  if (err !== undefined && (err.code ?? err.message)) {
    return `error=${JSON.stringify(err).slice(0, 80)}`;
  }
  return undefined;
}
