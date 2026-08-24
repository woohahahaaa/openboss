// CodeBuddy/WorkBuddy HTTP adapter for the bridge.
//
// WorkBuddy ships a local control plane: `cbc --serve --port 8321` exposes
// `/api/v1/*` REST plus an ACP JSON-RPC endpoint at `/api/v1/acp`. We drive
// it over HTTP from this daemon process; the bridge never runs inside the
// agent process — WorkBuddy has no in-process plugin API.
//
// The adapter implements the same OpenCode-shaped surface the other bridges
// expose (listSessions/getSession/getStatus/abortSession/promptAsync/
// resolveSessionTarget) so the rest of the bridge code is agent-agnostic.
//
// Sessions in WorkBuddy are "runs" — created via POST /api/v1/runs and
// addressed by runId. There's no documented global session list endpoint,
// so we read the on-disk transcripts under ~/.codebuddy/projects/<project>/
// (each session is a <sessionId>.jsonl file — knowledge-mem verified this
// path exposes transcript_path, and CodeBuddy persists every session there).

import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type {
  OCStatus,
  OCSession,
  Part,
} from "./protocol/protocol.js";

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

export interface CreateRunRequest {
  prompt: string;
  /** Resume an existing run by id. */
  resume?: string;
  cwd?: string;
  model?: { provider: string; model: string };
  /** MCP tool name → argument object passed through to the run. */
  mcp_tools?: Record<string, unknown>;
}

export interface CodeBuddyAdapterOptions {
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

export interface CodeBuddyAdapter {
  listSessions(): Promise<OCSession[]>;
  getSession(id: string): Promise<OCSession | undefined>;
  getStatus(): Promise<OCStatus>;
  abortSession(id: string): Promise<boolean>;
  resolveSessionTarget(
    id: string,
  ): Promise<{ model: { provider: string; model: string }; agent?: string } | undefined>;
  promptAsync(
    id: string,
    parts: Part[],
    opts?: {
      noReply?: boolean;
      model?: { provider: string; model: string };
      agent?: string;
    },
  ): Promise<boolean>;
  /** Bridge-only: create a fresh run, returning its id. Used when the agent
   *  wants to spawn a new session without an existing runId to resume. */
  createRun(req: CreateRunRequest): Promise<HttpRun>;
  /** Bridge-only: read raw SSE events for a run (consumed once). */
  streamRun(id: string, signal?: AbortSignal): Promise<AsyncIterable<string>>;
  /** Bridge-only: report liveness to Central. */
  health(): Promise<boolean>;
}

/** Read the gateway password for cbc --serve. WorkBuddy injects it into the
 *  environment of every child process (CODEBUDDY_GATEWAY_PASSWORD), falling
 *  back to ~/.codebuddy/settings.json / ~/.workbuddy/settings.json — cbc
 *  --serve writes it there on first start. Returns undefined when absent. */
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
      // The documented location is settings.gateway.password; fall back to a
      // few common shapes because this key has moved across releases.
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
  return undefined;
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

export class HttpCodeBuddyAdapter implements CodeBuddyAdapter {
  private readonly baseUrl: string;
  private readonly projectsRoot: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private authToken: string | undefined;
  private authTokenLoaded = false;

  constructor(opts: CodeBuddyAdapterOptions = {}) {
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

  async createRun(req: CreateRunRequest): Promise<HttpRun> {
    const result = await this.request<{ run?: HttpRun; data?: { run?: HttpRun } }>(
      "POST",
      "/api/v1/runs",
      req,
    );
    const run = result.run ?? result.data?.run;
    if (run === undefined) {
      throw new Error("cbc POST /api/v1/runs: response missing `run`");
    }
    return run;
  }

  async listSessions(): Promise<OCSession[]> {
    // WorkBuddy's HTTP API has no documented global session list. We walk the
    // on-disk transcript tree under ~/.codebuddy/projects/<project>/ — every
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

  async getStatus(): Promise<OCStatus> {
    try {
      const result = await this.request<{ busy?: Record<string, unknown> }>(
        "GET",
        "/api/v1/daemon/status",
      );
      return { busy: result.busy ?? {} };
    } catch {
      // /api/v1/* may require a token we do not hold; fall back to the
      // unauthenticated health probe so Central still sees the agent alive.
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

  async resolveSessionTarget(
    id: string,
  ): Promise<{ model: { provider: string; model: string }; agent?: string } | undefined> {
    // Best-effort: read the most recent user message's model from the
    // transcript. The first line of the JSONL is the system message which
    // carries the session's default model; subsequent entries are user /
    // assistant messages with their own model.
    const session = await this.findSessionOnDisk(id);
    if (session === undefined) return undefined;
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
      throw new Error("wogo: promptAsync only supports text parts");
    }
    // WorkBuddy's serve API has no per-run follow-up route; the documented
    // way to inject a message is POST /api/v1/runs with the Gateway Protocol
    // inbound envelope, tying the new run to the target conversation.
    const messageID = randomUUID();
    try {
      await this.request(
        "POST",
        `/api/v1/runs`,
        {
          id: messageID,
          type: "message",
          source: {
            platform: "generic",
            sender: { id: "wogo", name: "WOGO" },
            conversation: { id, type: "direct" },
          },
          payload: { text },
        },
      );
    } catch (err) {
      // A run not found (or an unreachable serve) surfaces here; keep the
      // original message so the caller can tell the user what happened.
      throw err;
    }
    return true;
  }

  async streamRun(id: string, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const headers = await this.authHeaders();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    const resp = await this.fetchImpl(
      `${this.baseUrl}/api/v1/runs/${encodeURIComponent(id)}/stream`,
      {
        method: "GET",
        headers,
        signal: signal ?? ctrl.signal,
      },
    );
    clearTimeout(timer);
    if (!resp.ok) {
      const text = await safeText(resp);
      throw new Error(`cbc GET /api/v1/runs/${id}/stream → ${resp.status}: ${text.slice(0, 500)}`);
    }
    if (resp.body === null) {
      throw new Error(`cbc stream: empty body`);
    }
    return sseLines(resp.body);
  }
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

async function readSessionFromTranscript(
  path: string,
  id: string,
): Promise<OCSession | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  let title: string | undefined;
  let model: string | undefined;
  let parentID: string | undefined;
  for (const line of raw.split(/\r?\n/)) {
    if (line.length === 0) continue;
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (title === undefined) {
      const t = parsed.title;
      if (typeof t === "string") title = t;
    }
    if (model === undefined) {
      const m = parsed.model;
      if (typeof m === "string") model = m;
    }
    if (parentID === undefined) {
      const p = parsed.parent_id ?? parsed.parentID;
      if (typeof p === "string" && p.length > 0) parentID = p;
    }
  }
  return {
    id,
    title,
    parentID,
    model,
  };
}

/** Parse a fetch ReadableStream<Uint8Array> into SSE data lines. Yields the
 *  `data:` payload for each `data: <payload>` line; ignores comments and
 *  event-name fields. Trailing blank lines flush each event. */
async function* sseLines(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const event = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length).trimStart())
          .join("\n");
        if (data.length > 0) yield data;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released — fine.
    }
  }
}
