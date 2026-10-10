// Bounded per-session message archive for the get.user_message /
// get.agent_message capabilities. Filled by the session/event translator
// (one entry per committed user/message and assistant/message, newest first),
// queried by the sub-functions. Live-session only: a session that produced no
// committed message while the plugin was mounted simply has no archived
// entry, and the capability reports nothing rather than faking history.

import type { MessageView } from "./sub-function/contract.js";
import type { DshContentBlock, DshSessionEvent } from "./dsh-types.js";

const DEFAULT_CAP = 20;

export class MessageArchive {
  private readonly perSession = new Map<string, MessageView[]>();
  private readonly cap: number;

  constructor(cap = DEFAULT_CAP) {
    this.cap = cap;
  }

  /** Record one committed message event (newest first, bounded). */
  record(sessionID: string, event: DshSessionEvent): void {
    const view = messageViewOf(event);
    if (view === undefined) return;
    const list = this.perSession.get(sessionID) ?? [];
    this.perSession.set(sessionID, [view, ...list].slice(0, this.cap));
  }

  /** Newest matching message, or the exact messageID when given. */
  find(sessionID: string, role: "user" | "assistant", messageID?: string): MessageView | undefined {
    const list = this.perSession.get(sessionID) ?? [];
    if (messageID !== undefined) return list.find((m) => m.id === messageID);
    return list.find((m) => m.role === role);
  }
}

/** Project one committed session event onto the MessageView shape, or
 *  undefined for events that carry no archived message. */
function messageViewOf(event: DshSessionEvent): MessageView | undefined {
  if (event.type === "user/message") {
    const message = event.data as { id?: unknown; content?: unknown; source?: { kind?: unknown } };
    const text = textOf(message.content);
    const id = typeof message.id === "string" ? message.id : undefined;
    if (id === undefined) return undefined;
    return { id, role: "user", text };
  }
  if (event.type === "assistant/message") {
    const message = event.data.message as { id?: unknown; content?: unknown } | undefined;
    if (message === undefined) return undefined;
    const id = typeof message.id === "string" ? message.id : undefined;
    if (id === undefined) return undefined;
    return { id, role: "assistant", text: textOf(message.content) };
  }
  return undefined;
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content as DshContentBlock[]) {
    if (block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}
