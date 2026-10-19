// dsh session events → Center forwarding. This file plays the optional
// "translator" role from EYE/_Design Doc/Architecture.md §4.3: it converts
// DeepSeek Harness SessionEvents and agent status transitions into
// unified-envelope inputs the manager forwards to Center (time/host/agentType
// are stamped by the manager). It is imported only by openboss-EYE.ts — never
// by the manager, and never by a sub-function.
//
// Mapping (dsh → EYE unified event):
//   user/message (source.kind === "user")  → user_text_input (revives a
//                                            stopped session, resets counters)
//   assistant/message with text            → agent_text_output
//   tool/call                              → agent_tool_call
//   agent/status → idle                    → session_idle (+ stop suppression)
//   turn/end reason aborted                → session_abort (+ suppression)
//   turn/end reason error                  → agent_system_info (log-only
//                                            system notice; never an abort)
//   session/title                          → title cache only (sessionName)
//   a standalone `boss_stop` user line     → boss_stop (tool-free fallback)
//
// Injected context (user/message with a non-user source: subdir AGENTS.md,
// file notices, reminders from other plugins) is NOT user activity and is
// never forwarded. The EYE's own injected reminder echo is additionally
// swallowed by the reminder-echo tracker (it carries source.kind "user",
// because the model must see it as a user turn).
//
// Event payloads are read defensively as records: shapes evolve across dsh
// versions and the EYE only needs the session-correlation fields.

import { randomUUID } from "node:crypto";

import {
  EVENT,
  type ActiveDetail,
  type StopRequestDetail,
  type TerminalDetail,
  type TextOutputDetail,
  type ToolCallDetail,
  type UnifiedEnvelopeInput,
} from "./protocol.js";
import type { DshAgent, DshSession, DshSessionEvent } from "./dsh-types.js";
import type { SendFrame } from "./frames.js";
import type { StopSuppressor } from "./stop-suppressor.js";
import type { ReminderEchoTracker } from "./reminder-correlation.js";
import type { TitleCache } from "./title-cache.js";
import type { MessageArchive } from "./message-archive.js";
import { projectNameOf } from "./project-name.js";

/** Single-line text marker that also signals a stop (tool-free fallback). */
const BOSS_STOP_MARKER = "boss_stop";

export interface DshEventDeps {
  send: SendFrame;
  suppressor: StopSuppressor;
  /** This host's base directory (process cwd at mount), attached to event
   *  details when the session carries no cwd of its own. */
  directory: string;
  reminderEcho: ReminderEchoTracker;
  titles: TitleCache;
  messages: MessageArchive;
  /** Optional sanitized debug logger (env-gated by the entry). */
  debug?: (message: string) => void;
}

export interface SessionEventTranslator {
  handleSessionEvent(session: DshSession, event: DshSessionEvent): void;
  handleAgentStatus(agent: DshAgent, status: string): void;
}

export function makeSessionEventTranslator(deps: DshEventDeps): SessionEventTranslator {
  const { send, suppressor, directory, reminderEcho, titles, messages, debug } = deps;

  const log = (message: string): void => debug?.(message);

  /** Attach the session's display title and project name to an envelope when
   *  the host knows them, so Center refreshes the displayed name on every
   *  event and can group sessions by project without waiting for a poll. */
  const withName = <P>(session: DshSession, env: UnifiedEnvelopeInput<P>): UnifiedEnvelopeInput<P> => {
    const name = titles.get(session);
    const project = projectNameOf(session);
    const next: UnifiedEnvelopeInput<P> = { ...env };
    if (name !== undefined && name !== "") next.sessionName = name;
    if (project !== "") next.projectName = project;
    return next;
  };

  const directoryOf = (session: DshSession): string | undefined => {
    const cwd = session.header.cwd;
    return cwd !== undefined && cwd.length > 0 ? cwd : directory;
  };

  const updatedAtOf = (event: DshSessionEvent): number | undefined => {
    return Number.isFinite(event.time) && event.time > 0 ? Math.floor(event.time / 1000) : undefined;
  };

  const activeDetail = (session: DshSession, event: DshSessionEvent): ActiveDetail => {
    const dir = directoryOf(session);
    const updatedAt = updatedAtOf(event);
    const parent = session.header.parentSession;
    return {
      ...(dir !== undefined ? { directory: dir } : {}),
      ...(parent !== undefined ? { parentSessionID: parent } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  };

  const terminal = (session: DshSession, event: DshSessionEvent): TerminalDetail => {
    const dir = directoryOf(session);
    return { ...(dir !== undefined ? { directory: dir } : {}) };
  };

  return {
    handleSessionEvent(session, event) {
      try {
        const sessionID = session.id;
        switch (event.type) {
          case "session/title": {
            titles.note(sessionID, event);
            return;
          }
          case "user/message": {
            const message = event.data as {
              id?: unknown;
              content?: unknown;
              source?: { kind?: unknown };
            };
            if (message.source?.kind !== "user") return; // injected context, not user activity
            const text = textOfContent(message.content);
            if (reminderEcho.shouldSuppress(sessionID, text)) {
              log(`event: swallowed reminder echo session=${sessionID}`);
              return;
            }
            messages.record(sessionID, event);
            if (containsStandaloneStopMarker(text)) {
              // Tool-free stop fallback: a standalone `boss_stop` line means
              // the session is finished/blocked. Center records the stop;
              // suppression keeps the wrap-up stream from resurrecting it.
              suppressor.suppress(sessionID);
              const detail: StopRequestDetail = {
                requestID: randomUUID(),
                ...(directoryOf(session) !== undefined ? { directory: directoryOf(session) } : {}),
              };
              void send(withName(session, { sessionID, event: { type: EVENT.BossStop, detail } }));
              return;
            }
            // Genuine user input revives a stopped session.
            suppressor.clear(sessionID);
            void send(withName(session, { sessionID, event: { type: EVENT.UserTextInput, detail: activeDetail(session, event) } }));
            return;
          }
          case "assistant/message": {
            messages.record(sessionID, event);
            const message = event.data.message as { content?: unknown } | undefined;
            if (message === undefined || !hasTextContent(message.content)) return;
            if (suppressor.isSuppressed(sessionID)) return; // wrap-up after stop
            const detail: TextOutputDetail = activeDetail(session, event);
            void send(withName(session, { sessionID, event: { type: EVENT.AgentTextOutput, detail } }));
            return;
          }
          case "tool/call": {
            if (suppressor.isSuppressed(sessionID)) return; // wrap-up after stop
            const name = (event.data as { name?: unknown }).name;
            const detail: ToolCallDetail = {
              ...activeDetail(session, event),
              ...(typeof name === "string" && name.length > 0 ? { toolName: name } : {}),
            };
            void send(withName(session, { sessionID, event: { type: EVENT.AgentToolCall, detail } }));
            return;
          }
          case "turn/end": {
            const reason = (event.data as { reason?: { kind?: unknown; message?: unknown; error?: unknown } }).reason;
            const kind = reason?.kind;
            if (kind === "aborted") {
              suppressor.suppress(sessionID);
              void send(withName(session, { sessionID, event: { type: EVENT.SessionAbort, detail: terminal(session, event) } }));
              return;
            }
            if (kind === "error") {
              // A failed turn is a system notice, not output: agent_system_info
              // is log-only on Center's side and never refreshes the quiet
              // clock or resets the reminder episode; the session is not
              // aborted. The turn is over, so the agent's wrap-up stays
              // suppressed.
              suppressor.suppress(sessionID);
              const message = typeof reason?.error === "string" && reason.error.length > 0
                ? reason.error
                : typeof reason?.message === "string" && reason.message.length > 0
                  ? reason.message
                  : undefined;
              const dir = directoryOf(session);
              void send(withName(session, {
                sessionID,
                event: {
                  type: EVENT.AgentSystemInfo,
                  detail: {
                    ...(message !== undefined ? { message } : {}),
                    ...(dir !== undefined ? { directory: dir } : {}),
                  },
                },
              }));
            }
            return;
          }
          default:
            return;
        }
      } catch (err) {
        log(`event hook error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    handleAgentStatus(agent, status) {
      try {
        if (status !== "idle") return;
        const session = agent.session;
        suppressor.suppress(session.id);
        void send(
          withName(session, {
            sessionID: session.id,
            event: { type: EVENT.SessionIdle, detail: terminal(session, { type: "agent/status", seq: 0, time: Date.now(), data: {} }) },
          }),
        );
      } catch (err) {
        log(`agent status hook error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

/** Joined text of the text blocks in a content array ("" when none). */
export function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block !== null && typeof block === "object") {
      const rec = block as { type?: unknown; text?: unknown };
      if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

function hasTextContent(content: unknown): boolean {
  return textOfContent(content).trim().length > 0;
}

/** True when some line of the text is exactly the stop marker. */
export function containsStandaloneStopMarker(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().toLowerCase() === BOSS_STOP_MARKER) return true;
  }
  return false;
}
