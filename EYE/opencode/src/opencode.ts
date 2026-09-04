// Thin wrapper around @opencode-ai/sdk for the calls EYE's sub-functions make.
// Ported from _legacy/opencode/src/opencode.ts with one deliberate change: the
// get-session-info path enriches the session's model from its most recent user
// message (the behavior _legacy/opencode's own test suite expects but its
// getSession doesn't yet provide). listSessions stays cheap (no per-session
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
  resolveSessionTarget(id: string): Promise<{ model: { providerID: string; modelID: string }; agent?: string } | undefined>;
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

  /** Find the model (and agent) the session's most recent user message used,
   *  so a reminder is answered by the same model the user was chatting with
   *  instead of the server default. */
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
    opts?: { noReply?: boolean; model?: { providerID: string; modelID: string }; agent?: string },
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
  const obj = asRecord(s) ?? {};
  return {
    id: String(obj.id ?? ""),
    title: typeof obj.title === "string" ? obj.title : undefined,
    parentID: typeof obj.parentID === "string" ? obj.parentID : undefined,
    archived:
      typeof obj.time === "object" && obj.time !== null && "archived" in (obj.time as Record<string, unknown>)
        ? ((obj.time as Record<string, unknown>).archived as number)
        : undefined,
    time:
      typeof obj.time === "object" && obj.time !== null
        ? (obj.time as Record<string, unknown>)
        : undefined,
    model: typeof obj.model === "string" ? obj.model : undefined,
  };
}

/** Pin a session to its host project/workspace so Center routes oc.session.get
 *  polls to this exact eye; a session with no project stays NO_PROJECT ("-1")
 *  and can never be claimed by a foreign workspace. */
function withProject(session: OCSession, project: string | undefined): OCSession {
  return { ...session, project: project || NO_PROJECT };
}

/** Normalize one SDK message into the contract's MessageView. */
function toMessageView(m: unknown): MessageView | undefined {
  const obj = asRecord(m);
  const info = obj === undefined ? undefined : asRecord(obj.info);
  if (info === undefined) return undefined;
  const id = stringOf(info.id);
  if (id === undefined) return undefined;
  const role =
    info.role === "user" ? ("user" as const) : info.role === "assistant" ? ("assistant" as const) : undefined;
  if (role === undefined) return undefined;
  let text = "";
  const rawParts = obj === undefined ? undefined : obj.parts;
  if (Array.isArray(rawParts)) {
    for (const p of rawParts) {
      const pr = asRecord(p);
      if (pr?.type === "text" && typeof pr.text === "string") {
        text = pr.text;
        break;
      }
    }
  }
  const modelInfo = asRecord(info.model);
  const model =
    modelInfo !== undefined &&
    typeof modelInfo.providerID === "string" &&
    typeof modelInfo.modelID === "string"
      ? `${modelInfo.providerID}/${modelInfo.modelID}`
      : undefined;
  const agent = stringOf(info.agent);
  return {
    id,
    role,
    text,
    ...(model !== undefined ? { model } : {}),
    ...(agent !== undefined ? { agent } : {}),
  };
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
