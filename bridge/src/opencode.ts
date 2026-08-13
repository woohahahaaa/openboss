// Thin wrapper around @opencode-ai/sdk for the calls Central asks us to make.
// We use the generated client (typed) rather than rolling our own fetch — the
// SDK is what OpenCode itself ships, so wire format drift stays OpenCode's
// problem. The `throwOnError: true` flag is passed so a non-2xx response
// surfaces as a thrown Error we can convert into a Central-facing error
// frame.

import type { OpencodeClient } from "@opencode-ai/sdk/client";
import type {
  OCStatus,
  OCSession,
  Part,
} from "./protocol/protocol.js";

export interface OpenCodeAdapter {
  listSessions(): Promise<OCSession[]>;
  getSession(id: string): Promise<OCSession | undefined>;
  getStatus(): Promise<OCStatus>;
  abortSession(id: string): Promise<boolean>;
  resolveSessionTarget(id: string): Promise<{ model: { providerID: string; modelID: string }; agent?: string } | undefined>;
  promptAsync(
    id: string,
    parts: Part[],
    opts?: {
      noReply?: boolean;
      model?: { providerID: string; modelID: string };
      agent?: string;
    },
  ): Promise<boolean>;
}

/** Concrete adapter backed by the OpenCode SDK client. */
export class SdkOpenCodeAdapter implements OpenCodeAdapter {
  private readonly client: OpencodeClient;
  private readonly directory: string;

  constructor(client: OpencodeClient, directory: string) {
    this.client = client;
    this.directory = directory;
  }

  private queryDir(): { directory?: string } {
    // Pin directory at the request boundary so a bridge running for a
    // specific workspace always hits that workspace's data, never a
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
    return sessions.map(toOCSession);
  }

  async getSession(id: string): Promise<OCSession | undefined> {
    try {
      const result = await this.client.session.get({
        throwOnError: true,
        path: { id },
        query: this.queryDir(),
      });
      const session = unwrap(result);
      if (session === undefined || session === null) return undefined;
      const oc = toOCSession(session);
      // Best-effort: derive the model from the session's most recent user
      // message. Adds one messages call per session per poll.
      const target = await this.resolveSessionTarget(id);
      if (target !== undefined) {
        oc.model = `${target.model.providerID}/${target.model.modelID}`;
      }
      return oc;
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

  /** Find the model (and agent) the session's most recent user message used,
   *  so a reminder is answered by the same model the user was chatting with
   *  instead of the server default. Mirrors the reference wogo plugin. */
  async resolveSessionTarget(
    id: string,
  ): Promise<{ model: { providerID: string; modelID: string }; agent?: string } | undefined> {
    const result = await this.client.session.messages({
      throwOnError: true,
      path: { id },
      query: { ...this.queryDir(), limit: 100 },
    });
    const messages = unwrap(result);
    if (!Array.isArray(messages)) return undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      const info = asRecord((messages[i] as Record<string, unknown> | undefined)?.info);
      if (info === undefined || info.role !== "user") continue;
      const model = asRecord(info.model);
      if (model === undefined) continue;
      const providerID = typeof model.providerID === "string" ? model.providerID : undefined;
      const modelID = typeof model.modelID === "string" ? model.modelID : undefined;
      if (providerID === undefined || modelID === undefined) continue;
      const agent = typeof info.agent === "string" ? info.agent : undefined;
      return { model: { providerID, modelID }, ...(agent !== undefined ? { agent } : {}) };
    }
    return undefined;
  }

  async promptAsync(
    id: string,
    parts: Part[],
    opts?: { noReply?: boolean; model?: { providerID: string; modelID: string }; agent?: string },
  ): Promise<boolean> {
    // The SDK expects richer part shapes for promptAsync; we only support
    // text parts here. Anything else would need explicit conversion.
    const textParts: Array<{ type: "text"; text: string }> = [];
    for (const p of parts) {
      if (p.type !== "text") {
        throw new Error(`wogo: promptAsync only supports text parts, got ${p.type}`);
      }
      textParts.push({ type: "text", text: p.text ?? "" });
    }
    const body = {
      parts: textParts,
      noReply: opts?.noReply ?? false,
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(opts?.agent !== undefined ? { agent: opts.agent } : {}),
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

/** Narrow the SDK Session type to the small subset our protocol exposes. */
function toOCSession(s: unknown): OCSession {
  const obj = s as Record<string, unknown>;
  return {
    id: String(obj.id ?? ""),
    title: typeof obj.title === "string" ? obj.title : undefined,
    parentID: typeof obj.parentID === "string" ? obj.parentID : undefined,
    archived:
      typeof obj.time === "object" && obj.time !== null && "archived" in obj.time
        ? ((obj.time as Record<string, unknown>).archived as number)
        : undefined,
    time:
      typeof obj.time === "object" && obj.time !== null
        ? (obj.time as Record<string, unknown>)
        : undefined,
    model: typeof obj.model === "string" ? obj.model : undefined,
  };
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