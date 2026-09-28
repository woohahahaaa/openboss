// OpenCode event hook → Center forwarding. This file plays the optional
// "translator" role from EYE/_Design Doc/Architecture.md §4.3: it converts OpenCode's raw
// hook events into the standard EYE event envelopes the manager forwards to
// Center (20260904-0920-communication-update-unified-message-format.md §二/§三).
// It is imported only by openboss-EYE.ts — never by the manager, and never by
// a sub-function.
//
// Ported from _legacy/opencode/src/events.ts. We decide which events represent
// session activity and forward them as EYE→Center events, and which represent
// the session going idle/stopped. Tool parts whose `tool === "boss_stop"` are
// skipped — that tool's own boss_stop event is the authoritative stop signal,
// and we don't want to double-count it as activity.

import {
  EVENT,
  type AbortEventPayload,
  type ActivePayload,
  type CommandPayload,
  type DeletedEventPayload,
  type IdleEventPayload,
  type OCSession,
  type SessionInfoPayload,
  type StopPayload,
  type SystemNoticePayload,
  type UnifiedEnvelopeInput,
  type WaitingDecisionPayload,
} from "./protocol.js";
import type { StopSuppressor } from "./stop-suppressor.js";

/** Field name for the session parent in Session; keeps it a single source. */
const BOSS_COMMAND_PREFIX = "/boss";
/** Single-line text marker that also signals a stop (tool-free fallback). */
const BOSS_STOP_MARKER = "boss_stop";

/** OpenCode V2 renamed the streaming family to `session.next.*`; some builds
 *  deliver it without the `next.` segment. Normalize both to one spelling so a
 *  single case arm matches either. Everything else passes through unchanged. */
function baseEventType(type: string): string {
  return type.startsWith("session.next.") ? `session.${type.slice("session.next.".length)}` : type;
}

/** Tool name by callID: V2's `session.tool.success` carries no tool name, so
 *  remember it from the call's input-start event. Bounded like the other
 *  streaming state. */
const toolNameByCallID = new Map<string, string>();
const TOOL_NAME_CAP = 500;
function rememberToolName(callID: string | undefined, name: string | undefined): void {
  if (callID === undefined || name === undefined) return;
  toolNameByCallID.set(callID, name);
  if (toolNameByCallID.size > TOOL_NAME_CAP) {
    const oldest = toolNameByCallID.keys().next().value;
    if (oldest !== undefined) toolNameByCallID.delete(oldest);
  }
}
function recallToolName(callID: string | undefined): string | undefined {
  return callID === undefined ? undefined : toolNameByCallID.get(callID);
}

/** Minimal shape of an Event we need — narrowed locally because
 *  @opencode-ai/plugin isn't a runtime dep, so we can't import the SDK's
 *  union by name from a public path. The runtime inspects the live
 *  property and types it loosely here. */
interface RawEvent {
  type: string;
  properties?: Record<string, unknown>;
}

export interface EventHookDeps {
  send: SendEventFrame;
  suppressor: StopSuppressor;
  /** This plugin's workspace directory, attached to event payloads so Center
   *  can route reminders to the plugin that owns each session. */
  directory: string;
  /** SDK session lookup, used to walk the parent chain for active events.
   *  Optional: when absent, no ancestors are attached (Center falls back
   *  to parentID). */
  getSession?: (id: string) => Promise<OCSession | undefined>;
  reminderTracker?: ReminderTracker;
}

/** The send surface the event hook needs: one unified EYE→Center envelope
 *  (protocol.ts UnifiedEnvelopeInput); the manager stamps time/host/agentType. */
export type SendEventFrame = <D>(env: UnifiedEnvelopeInput<D>) => boolean;

// Reminder-echo correlation, single verification slot per session.
//
// Center sends a `remind`; the plugin injects it as a USER-role message. That
// injected message fires the same "user sent a message" events as a real user,
// so the plugin must tell its own echo apart from genuine input. The rule
// (see the EYE design docs §六):
//   - One verification task per session (single slot). A new remind replaces
//     the slot text; the slot is only cleared by an exact text match.
//   - When a user message's TEXT part equals the slot text exactly, that
//     message is the echo: its user event is swallowed and the slot is freed.
//   - The message.updated event may arrive before the text part, so an
//     unclassified user message is held (awaitPending) until its own text part
//     arrives (which always happens), with a bounded fallback.
type EchoKind = "echo" | "real";

/** Per-process state shared by every hook instance so sibling plugins in one
 *  process all swallow the same injected reminder. */
type ReminderState = {
  /** sessionID -> expected echo text. Single sticky slot per session. */
  slotBySession: Map<string, string>;
  /** messageID -> classification once its text part was seen, with a `ts`
   *  prune clock so the map cannot grow unbounded. */
  classifiedByMessage: Map<string, { kind: EchoKind; ts: number }>;
  /** messageID -> sessionID whose message.updated arrived before its text part. */
  heldByMessage: Map<string, { sessionID: string; expiresAt: number }>;
  lastPrune: number;
};

export interface ReminderTracker {
  register(sessionID: string, text: string): void;
  clear(sessionID: string): void;
  clearTerminal(sessionID: string): void;
  matches(event: RawEvent): boolean;
  resolvePending(sessionID: string, messageID: string, text: string | undefined): void;
  awaitPending(sessionID: string, messageID: string): Promise<boolean>;
}

/** How long a held user message waits for its own text part before being
 *  released as a genuine user message. Real messages' text parts always arrive
 *  within milliseconds; this is only a safety net for pathological agents. */
const HOLD_RESOLVE_MS = 2_000;
/** Memory guard for per-message classification records. */
const CLASSIFIED_TTL_MS = 60_000;
/** Memory guard for stale verification slots (a reminding episode is minutes). */
const SLOT_TTL_MS = 30 * 60_000;
/** Prune the transient maps at most this often. */
const PRUNE_THROTTLE_MS = 1_000;

type ReminderGlobal = typeof globalThis & {
  __wogoReminderState?: ReminderState;
};

const reminderGlobal = globalThis as ReminderGlobal;
const newState = (): ReminderState => ({
  slotBySession: new Map(),
  classifiedByMessage: new Map(),
  heldByMessage: new Map(),
  lastPrune: 0,
});
const sharedState = reminderGlobal.__wogoReminderState ?? (reminderGlobal.__wogoReminderState = newState());

export function makeReminderTracker(
  now: () => number = Date.now,
  state: ReminderState = sharedState,
): ReminderTracker {
  const prune = (): void => {
    const cutoff = now();
    if (cutoff - state.lastPrune < PRUNE_THROTTLE_MS) return;
    state.lastPrune = cutoff;
    for (const [mid, held] of state.heldByMessage) {
      if (held.expiresAt <= cutoff) state.heldByMessage.delete(mid);
    }
    for (const [mid, rec] of state.classifiedByMessage) {
      if (cutoff - rec.ts >= CLASSIFIED_TTL_MS) state.classifiedByMessage.delete(mid);
    }
  };
  const classify = (messageID: string, kind: EchoKind): void => {
    state.classifiedByMessage.set(messageID, { kind, ts: now() });
  };
  return {
    register(sessionID, text) {
      // 任务唯一 + 内容更新：Map 天然是单槽，新任务覆盖旧任务文字。
      state.slotBySession.set(sessionID, text);
    },
    clear(sessionID) {
      // 注入失败（promptAsync 拒绝/抛错）：不会再有回声，清掉核验任务。
      state.slotBySession.delete(sessionID);
    },
    // 核验状态保持：idle/abort/stop/deleted 都**不**清除核验任务；
    // 只有精确匹配（或注入失败 clear、或被新任务覆盖）才说话。
    clearTerminal() {
      prune();
    },
    resolvePending(sessionID, messageID, text) {
      const expected = state.slotBySession.get(sessionID);
      if (expected === undefined) return;
      if (text !== undefined && text !== expected) return;
      classify(messageID, "echo");
      state.slotBySession.delete(sessionID);
    },
    matches(event) {
      prune();
      const type = baseEventType(event.type);
      const props = asRecord(event.properties);
      const info = asRecord(event.properties?.info);
      const part = asRecord(event.properties?.part);
      const sessionID =
        stringOrUndefined(info?.sessionID) ??
        stringOrUndefined(part?.sessionID) ??
        stringOrUndefined(props?.sessionID);
      if (sessionID === undefined) return false;
      const messageID =
        stringOrUndefined(info?.id) ??
        stringOrUndefined(part?.messageID) ??
        stringOrUndefined(props?.messageID);

      // 已分类为回声的消息：其所有事件（updated/text part/tool part）一律吞掉。
      if (messageID !== undefined && state.classifiedByMessage.get(messageID)?.kind === "echo") {
        return true;
      }

      // V2: the injected reminder comes back as an admitted user prompt whose
      // text equals the slot verbatim — classify it here, no waiting needed
      // (the text rides the event itself).
      if (type === "session.prompt.admitted" || type === "session.prompted") {
        const prompt = asRecord(props?.prompt);
        const text = stringOrUndefined(prompt?.text);
        const expected = text !== undefined ? state.slotBySession.get(sessionID) : undefined;
        if (expected !== undefined && text === expected) {
          if (messageID !== undefined) classify(messageID, "echo");
          state.slotBySession.delete(sessionID);
          return true;
        }
        if (messageID !== undefined) classify(messageID, "real");
        return false;
      }

      const isTextPart = type === "message.part.updated"
        && stringOrUndefined(part?.type) === "text";
      const isUser = type === "message.updated" && stringOrUndefined(info?.role) === "user";
      const toolState = asRecord(part?.state);
      const isTool = type === "message.part.updated" && stringOrUndefined(part?.tool) !== undefined && stringOrUndefined(toolState?.status) === "completed";

      if (isTextPart) {
        const text = stringOrUndefined(part?.text);
        const expected = text !== undefined ? state.slotBySession.get(sessionID) : undefined;
        if (expected !== undefined && text === expected) {
          // 精确命中：这就是提醒回声。记住其消息 ID，清除本任务。
          if (messageID !== undefined) classify(messageID, "echo");
          state.slotBySession.delete(sessionID);
          return true;
        }
        if (messageID !== undefined) classify(messageID, "real");
        return false;
      }
      if (isUser) {
        if (messageID === undefined) return false;
        const known = state.classifiedByMessage.get(messageID);
        if (known?.kind === "echo") return true;
        if (known?.kind === "real") return false;
        // 正文还没到：挂起，等 awaitPending 轮询到正文分类后放行/吞掉。
        state.heldByMessage.set(messageID, { sessionID, expiresAt: now() + HOLD_RESOLVE_MS });
        return true;
      }
      if (isTool && messageID !== undefined && state.classifiedByMessage.get(messageID)?.kind === "echo") {
        return true;
      }
      return false;
    },
    async awaitPending(sessionID, messageID) {
      const deadline = now() + HOLD_RESOLVE_MS;
      while (now() < deadline) {
        prune();
        const known = state.classifiedByMessage.get(messageID);
        if (known !== undefined) {
          state.heldByMessage.delete(messageID);
          return known.kind === "echo";
        }
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      // 兜底：正文迟迟未现（极罕见空消息等），按真实用户消息放行。
      state.heldByMessage.delete(messageID);
      classify(messageID, "real");
      return false;
    },
  };
}

export type EventAction =
  | { kind: "active"; payload: ActivePayload }
  | { kind: "sessionInfo"; payload: SessionInfoPayload }
  // sourceMessageID, when present, is the message whose text part carried the
  // stop marker. It lets the event hook avoid treating that same message's
  // message.updated (role=user) as a genuine new user message that revives the
  // stop — it is semantically the stop itself, not a resume.
  | { kind: "stop"; payload: StopPayload; sourceMessageID?: string }
  | { kind: "abort"; payload: AbortEventPayload }
  | { kind: "idle"; payload: IdleEventPayload }
  | { kind: "deleted"; payload: DeletedEventPayload }
  | { kind: "command"; payload: CommandPayload }
  | { kind: "systemNotice"; payload: SystemNoticePayload }
  | { kind: "waitingDecision"; payload: WaitingDecisionPayload };

/** True when the event is a genuine user message (revives a stopped session). */
function isUserMessage(event: RawEvent): boolean {
  const type = baseEventType(event.type);
  /**
   * V2 admits a user prompt as `session.prompt.admitted` / `session.prompted`
   * with the prompt text on the event itself — that is the user speaking.
   */
  if (type === "session.prompt.admitted" || type === "session.prompted") return true;
  if (type !== "message.updated") return false;
  const info = asRecord(event.properties?.info);
  if (info === undefined) return false;
  return stringOrUndefined(info.role) === "user";
}

/** The message ID of a user message event, if it is one. */
function userMessageID(event: RawEvent): string | undefined {
  const type = baseEventType(event.type);
  if (type === "session.prompt.admitted" || type === "session.prompted") {
    return stringOrUndefined(asRecord(event.properties)?.messageID);
  }
  if (type !== "message.updated") return undefined;
  const info = asRecord(event.properties?.info);
  if (info === undefined) return undefined;
  if (stringOrUndefined(info.role) !== "user") return undefined;
  return stringOrUndefined(info.id);
}

/** The "providerID/modelID" model carried by the event, when it has one — the
 *  freshest model always wins over the cached session one. */
function modelFromEvent(event: RawEvent): string | undefined {
  const type = baseEventType(event.type);
  // V2 announces model switches on their own event (ModelRef = {id, providerID}).
  if (type === "session.model.switched") {
    const modelInfo = asRecord(asRecord(event.properties)?.model);
    if (modelInfo === undefined) return undefined;
    const providerID = stringOrUndefined(modelInfo.providerID);
    const modelID = stringOrUndefined(modelInfo.id) ?? stringOrUndefined(modelInfo.modelID);
    if (providerID === undefined || modelID === undefined) return undefined;
    return `${providerID}/${modelID}`;
  }
  const info = asRecord(event.properties?.info);
  const modelInfo = asRecord(info?.model);
  if (modelInfo === undefined) return undefined;
  if (typeof modelInfo.providerID !== "string" || modelInfo.providerID.length === 0) return undefined;
  if (typeof modelInfo.modelID !== "string" || modelInfo.modelID.length === 0) return undefined;
  return `${modelInfo.providerID}/${modelInfo.modelID}`;
}

export function makeEventHook(deps: EventHookDeps): (input: { event: unknown }) => Promise<void> {
  const { send, suppressor, directory, getSession, reminderTracker } = deps;
  const withDir = <P extends { sessionID: string }>(payload: P, dir?: string): P => ({
    ...payload,
    directory: dir ?? directory,
  });
  // Per-session cache of resolved parent chains (root → … → immediate parent).
  const chainCache = new Map<string, string[]>();
  // Per-session ID of the message whose text part carried the stop marker.
  // When a later message.updated for that exact message arrives (role=user),
  // it is the stop message itself — it must not revive the stopped session.
  const stopSourceBySession = new Map<string, string>();
  // Per-session title cache ("" = known-no-title). Keeps the per-event name
  // attach an O(1) hot path after the first lookup per session.
  const sessionNameCache = new Map<string, string>();
  // Per-session model cache ("" = known-no-model). Primed from the event's
  // own message where one is present, otherwise from getSession. Same O(1)
  // hot-path guarantee as the title cache.
  const sessionModelCache = new Map<string, string>();
  // （铁律，勿动）openCode 的 message.updated 是"快照变化就广播"，同一条
  // 消息（同一 sessionID:messageID）会被 agent 反复改动而重放多次。按
  // (sessionID, messageID) 去重，只报第一次，LRU 上限 2000（2026-09-03
  // opencode重复上报同一条消息快照.md §5）。只作用在 active 帧。
  const reportedMessageIDs = new Map<string, boolean>();
  // 命令帧独立的去重集：同一条消息的 active（用户输入文字）与 command
  // （用户输入命令）各报一次、互不占用，避免 /compact 的文本分片命令帧被
  // active 占用的同一 (sessionID,messageID) 误吞；后续分片刷新按同样键过滤。
  const reportedCommandIDs = new Map<string, boolean>();
  // 工具分片与文本分片同属一条消息（同一 messageID）；若共用同一去重键，
  // 先到的 assistant 文本会吞掉后到的工具行（Agent 调用其他工具）。按家族
  // 拆分：文本 / 工具 / 命令各自独立计数，互不互斥。
  const reportedToolIDs = new Map<string, boolean>();
  const REPORTED_MESSAGE_CAP = 2000;

  /** Cached title attach — the hook reads the envelope's sessionName from the
   *  cache ("" when unknown). sessionNameCache 照旧，标题挂在信封 sessionName。 */
  const cachedName = (sessionID: string): string => sessionNameCache.get(sessionID) ?? "";

  /** Attach the session title to an active payload when the host knows one,
   *  so Center refreshes the displayed name on every event — not just at
   *  session creation. Negatives are cached so the hot path stays cheap. */
  const attachName = async (p: ActivePayload): Promise<ActivePayload> => {
    const cached = sessionNameCache.get(p.sessionID);
    if (cached !== undefined) {
      if (cached !== "") p.sessionName = cached;
      return p;
    }
    let name = "";
    if (getSession !== undefined) {
      try {
        const sess = await getSession(p.sessionID);
        name = typeof sess?.title === "string" ? sess.title : "";
      } catch {
        name = "";
      }
    }
    sessionNameCache.set(p.sessionID, name);
    if (name !== "") p.sessionName = name;
    return p;
  };

  /** Attach the session model to an active payload when one is known, so
   *  Center refreshes it on every event instead of polling. The event's own
   *  message is the source of truth (freshest, and it updates the cache);
   *  otherwise fall back to the session object. Negatives are cached so the
   *  hot path stays cheap. */
  const attachModel = async (p: ActivePayload, fromEvent?: string): Promise<ActivePayload> => {
    if (fromEvent !== undefined && fromEvent !== "") {
      sessionModelCache.set(p.sessionID, fromEvent);
      p.model = fromEvent;
      return p;
    }
    const cached = sessionModelCache.get(p.sessionID);
    if (cached !== undefined) {
      if (cached !== "") p.model = cached;
      return p;
    }
    let model = "";
    if (getSession !== undefined) {
      try {
        const sess = await getSession(p.sessionID);
        model = typeof sess?.model === "string" && sess.model.length > 0 ? sess.model : "";
      } catch {
        model = "";
      }
    }
    sessionModelCache.set(p.sessionID, model);
    if (model !== "") p.model = model;
    return p;
  };

  return async ({ event }) => {
    try {
      const rawEvent = event as RawEvent;
      const reminderEvent = reminderTracker?.matches(rawEvent) ?? false;
      const action = await eventActionFor(event as RawEvent, getSession, chainCache);
      if (action === undefined) return;
      // Prefer the event's own location: V2 broadcasts every event to every
      // plugin instance, so the owning directory is the event's, not ours.
      const payload = withDir(
        action.payload,
        stringOrUndefined(asRecord((event as RawEvent).properties)?.__dir),
      );
      if (reminderEvent) {
        if (reminderTracker !== undefined && isUserMessage(rawEvent)) {
          const mid = userMessageID(rawEvent);
          if (mid !== undefined && !(await reminderTracker.awaitPending(payload.sessionID, mid))) {
          } else {
            return;
          }
        } else {
          return;
        }
      }
      if ((action.kind === "abort" || action.kind === "idle" || action.kind === "stop" || action.kind === "deleted") && reminderTracker !== undefined) {
        reminderTracker.clearTerminal(payload.sessionID);
      }
      if (action.kind === "active" && suppressor.isSuppressed(payload.sessionID)) {
        // Session is suppressed (stopped): only a genuine new user message may
        // revive it. Everything else (assistant message updates, text parts,
        // session.status busy, session.compacted, command.executed…) is the
        // agent's own wrap-up and is dropped — indefinitely, until the user
        // speaks again.
        if (isUserMessage(event as RawEvent)) {
          // A user message whose own text part carried the stop marker is the
          // stop, not a resume — keep it suppressed. Any other user message
          // (a new message ID) is a genuine new input and revives the session.
          const src = stopSourceBySession.get(payload.sessionID);
          const mid = userMessageID(event as RawEvent);
          if (src !== undefined && mid !== undefined && src === mid) {
            return;
          }
          suppressor.clear(payload.sessionID);
          stopSourceBySession.delete(payload.sessionID);
        } else {
          return;
        }
      }
      // （铁律，勿动）同一条消息的快照刷新直接吞掉，只报第一次。
      // abort / idle / stop / deleted 不受影响。active 与 command 按"家族"
      // 各自去重：文本 / 工具 / 命令互不占用，避免同一消息的助手文本分片
      // 吞掉后续工具行（Agent 调用其他工具）或命令行（用户调用其他工具）。
      if (action.kind === "active" || action.kind === "command") {
        const mid = messageIDFromEvent(rawEvent);
        if (mid !== undefined) {
          const key = payload.sessionID + ":" + mid;
          const dedup =
            action.kind === "command"
              ? reportedCommandIDs
              : (action.payload as { tool?: boolean }).tool === true
                ? reportedToolIDs
                : reportedMessageIDs;
          if (dedup.has(key)) return;
          dedup.set(key, true);
          if (dedup.size > REPORTED_MESSAGE_CAP) {
            const oldest = dedup.keys().next().value;
            if (oldest !== undefined) dedup.delete(oldest);
          }
        }
      }
      if (action.kind === "command") {
        // A slash command is a directive: forward it as user_command. It is
        // itself a session event (spec §三), so no separate activity frame.
        // A numeric /boss command stops the session via Center; suppressing
        // the wrap-up here silences OpenCode's room-abort toast exactly like
        // /boss stop does, so both command families read the same.
        if (action.payload.command === "boss") {
          suppressor.suppress(payload.sessionID);
        }
      }
      if (action.kind === "idle") {
        // The model finished replying / the user stopped. This is NOT a stop:
        // stop is an explicit user action (boss_stop tool, /boss stop, or
        // the stop marker). It only means the reply is over — suppress the
        // agent's wrap-up so it can't count as new activity, but do not send
        // session_stop, so Center never marks the session stopped on its own.
        suppressor.suppress(payload.sessionID);
      }
      if (action.kind === "stop") {
        // Session just went idle: suppress the session so the agent's own
        // wrap-up events (assistant updates, text parts) can't resurrect the
        // stop via event.active. Overlaps harmlessly with the boss_stop
        // tool's own suppression. Only a new user message clears it.
        suppressor.suppress(payload.sessionID);
        if (action.sourceMessageID !== undefined) {
          stopSourceBySession.set(payload.sessionID, action.sourceMessageID);
        }
      }
      if (action.kind === "sessionInfo") {
        // Prime the cache from session.created/updated so the first activity
        // after creation is already named without a store lookup. No frame is
        // sent anymore — the title rides the envelope's sessionName.
        const info = payload as SessionInfoPayload;
        if (info.title !== undefined) sessionNameCache.set(info.sessionID, info.title);
        return;
      }
      if (action.kind === "active") {
        // Every activity event carries the session title and model when the
        // host knows them, so Center refreshes both on every event instead of
        // waiting for the next session.created. The model comes from the
        // event's own message first (freshest), the session object as a
        // fallback.
        const active = payload as ActivePayload;
        await attachName(active);
        await attachModel(active, modelFromEvent(rawEvent));
      }
      const env = toEnvelope(action, payload, cachedName(payload.sessionID));
      const sent = send(env);
      // Best-effort. If the socket is offline the reconnect loop will
      // resync the activity stream via the welcome → re-register cycle
      // (Center treats reconnecting plugins as a full reset per design).
      void sent;
    } catch (err) {
      // A bad event must not bring the plugin down; surface via Center
      // error frame later from index.ts when wired, but for now swallow.
      void err;
    }
  };
}

/** Walk the parent chain from `startID` up to a session with no parent.
 *  Returns IDs in root-first order; `startID` itself is excluded. */
async function resolveAncestors(
  startID: string,
  getSession: ((id: string) => Promise<OCSession | undefined>) | undefined,
  cache: Map<string, string[]>,
): Promise<string[]> {
  if (getSession === undefined) return [];
  const cached = cache.get(startID);
  if (cached !== undefined) return cached;

  const chain: string[] = [];
  const visited = new Set<string>([startID]);
  let cursor: string | undefined = startID;
  while (cursor !== undefined) {
    const sess = await getSession(cursor);
    if (sess === undefined) break;
    const parentID = sess.parentID;
    if (parentID === undefined || parentID === "" || parentID === cursor) break;
    if (visited.has(parentID)) break;
    visited.add(parentID);
    chain.push(parentID);
    cursor = parentID;
  }
  // chain was built immediate-parent-first; flip to root-first.
  const rootFirst = chain.reverse();
  if (rootFirst.length > 0) cache.set(startID, rootFirst);
  return rootFirst;
}

/** Sessions carry their title in the Session object attached to
 *  session.created/session.updated. Forward it so Center can show the name
 *  without a slow per-session lookup. Deliberately synchronous: no extra SDK
 *  calls on this hot path. */
function sessionInfoAction(event: RawEvent): EventAction | undefined {
  const info = asRecord(event.properties?.info);
  if (info === undefined) return undefined;
  const sessionID = stringOrUndefined(info.id);
  if (sessionID === undefined) return undefined;
  const title = typeof info.title === "string" && info.title.length > 0 ? info.title : undefined;
  if (title === undefined) return undefined;
  return { kind: "sessionInfo", payload: { sessionID, title } };
}

/** Classify an event as activity, a stop, or neither. Async because
 *  resolving the parent chain requires an SDK call. */
async function eventActionFor(
  event: RawEvent,
  getSession: ((id: string) => Promise<OCSession | undefined>) | undefined,
  chainCache: Map<string, string[]>,
): Promise<EventAction | undefined> {
  switch (baseEventType(event.type)) {
    case "message.updated": {
      const info = asRecord(event.properties?.info);
      if (info === undefined) return undefined;
      const sessionID = stringOrUndefined(info.sessionID);
      if (sessionID === undefined) return undefined;
      const role = stringOrUndefined(info.role);
      if (role !== "user" && role !== "assistant") return undefined;
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
      if (role === "assistant") {
        const err = asRecord(info.error);
        if (err !== undefined && stringOrUndefined(err.name) === "MessageAbortedError") {
           return { kind: "abort", payload: { sessionID } };
        }
        // Assistant replies are plain activity (agent_text_output): they prove
        // the session is alive and keep the quiet clock honest, without the
        // user/revive semantics. The (sessionID, messageID) dedup gate below
        // swallows snapshot refreshes of the same message.
        return ancestors.length === 0
          ? { kind: "active", payload: { sessionID } }
          : { kind: "active", payload: { sessionID, ancestors } };
      }
      // Only genuine user messages are reported as activity (user:true).
      // 注意：非 boss 的斜杠命令（/compact 等）已确认无法识别——宿主不再投递
      // tui.command.execute，用户消息也不产生文本分片，识别非 boss 命令的能力
      // 归为 unsupported（web 端 user_tool 列按默认不支持占位显示）。
      return ancestors.length === 0
        ? { kind: "active", payload: { sessionID, user: true } }
        : { kind: "active", payload: { sessionID, user: true, ancestors } };
    }
    case "message.part.updated": {
      const part = asRecord(event.properties?.part);
      if (part === undefined) return undefined;
      const sessionID = stringOrUndefined(part.sessionID);
      if (sessionID === undefined) return undefined;
      // Skip OpenBoss tool parts — stop is signaled via the boss_stop event by
      // the tool's own execute(), and the boss/boss_progress tools report on
      // the monitoring itself: none of them counts as resumed work, so they
      // never flip the activity timestamp or revive a stopped session.
      const toolName = stringOrUndefined(part.tool);
      if (toolName !== undefined && (toolName === "boss" || toolName === "boss_stop" || toolName === "boss_progress"))
        return undefined;
      // A completed tool call is real progress: report it as activity with
      // tool:true (plus the tool name, so Center exempts the OpenBoss tools
      // from reviving a stopped session) — Center resets the reminder count
      // for any tool call, but only a user message or a non-OpenBoss tool
      // call revives. Intermediate pending/running/error states and tool
      // output deltas stay skipped so idle continues accruing while a tool
      // is still working.
      const toolState = asRecord(part.state);
      if (stringOrUndefined(part.tool) !== undefined && stringOrUndefined(toolState?.status) === "completed") {
        const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
        const base = { sessionID, tool: true, toolName: stringOrUndefined(part.tool) };
        return ancestors.length === 0 ? { kind: "active", payload: base } : { kind: "active", payload: { ...base, ancestors } };
      }
      if (stringOrUndefined(part.tool) !== undefined) return undefined;
      // Assistant completed text parts → agent_text_output（与 message.updated
      // 的 assistant 分支共用同一 (sessionID, messageID) 去重键，每条消息至多
      // 一条）。兜底：当宿主 SDK 的 message.updated 不带可用 role 时，assistant
      // 文本仍能被识别成 Agent 输出（subFunction 监控表「Agent输出文字」列）。
      if (part.role === "assistant" && stringOrUndefined(part.type) === "text" && part.synthetic !== true) {
        const st = asRecord(part.state);
        if (st !== undefined && stringOrUndefined(st.status) === "completed") {
          const text = stringOrUndefined(part.text);
          if (text !== undefined && text.trim().length > 0) {
            const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
            return ancestors.length === 0
              ? { kind: "active", payload: { sessionID } }
              : { kind: "active", payload: { sessionID, ancestors } };
          }
        }
        return undefined;
      }
      // A user-typed /boss quiet-threshold command arrives as a plain text
      // part when OpenCode does not know the slash command. Forward it as a
      // command directive (only when it carries an argument, so the partial
      // "/boss " keystroke states stay plain activity).
      if (stringOrUndefined(part.type) === "text" && part.synthetic !== true) {
        const text = stringOrUndefined(part.text);
        if (text !== undefined && containsStandaloneStopMarker(text)) {
          return { kind: "stop", payload: { sessionID }, sourceMessageID: stringOrUndefined(part.messageID) };
        }
        if (text !== undefined && text.startsWith(BOSS_COMMAND_PREFIX) && text.length > BOSS_COMMAND_PREFIX.length) {
          const args = text.slice(BOSS_COMMAND_PREFIX.length).trim();
          if (args.length > 0) {
            if (args === "stop") {
              return { kind: "stop", payload: { sessionID }, sourceMessageID: stringOrUndefined(part.messageID) };
            }
            const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
            return ancestors.length === 0
              ? { kind: "command", payload: { sessionID, command: "boss", args } }
              : { kind: "command", payload: { sessionID, command: "boss", args, ancestors } };
          }
        }
        // 非 boss 斜杠命令（/compact 等）能力归为 unsupported：宿主不投递
        // tui.command.execute 且用户消息无文本分片，无法识别，web 端 user_tool
        // 列按默认不支持占位。不再做分类上报以免误判普通 / 开头文本。
        return undefined;
      }
      return undefined;
    }
    // ---- OpenCode V2 streaming family -------------------------------------
    // V2 replaces message.updated / message.part.updated with a session.* family
    // (delivered with or without the `next.` segment). These arms restore the
    // same EYE actions the V1 arms produced: user input, agent text output and
    // completed tool calls each count as activity; reasoning deltas do not.
    case "session.prompt.admitted":
    case "session.prompted": {
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      const prompt = asRecord(props.prompt);
      const text = stringOrUndefined(prompt?.text) ?? "";
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
      // Parity with the V1 text-part path: the stop marker stops the session,
      // and a `/boss <args>` line is a command directive (not plain activity).
      if (containsStandaloneStopMarker(text)) {
        return {
          kind: "stop",
          payload: { sessionID },
          sourceMessageID: stringOrUndefined(props.messageID),
        };
      }
      if (text.startsWith(BOSS_COMMAND_PREFIX) && text.length > BOSS_COMMAND_PREFIX.length) {
        const args = text.slice(BOSS_COMMAND_PREFIX.length).trim();
        if (args === "stop") {
          return {
            kind: "stop",
            payload: { sessionID },
            sourceMessageID: stringOrUndefined(props.messageID),
          };
        }
        if (args.length > 0) {
          return ancestors.length === 0
            ? { kind: "command", payload: { sessionID, command: "boss", args } }
            : { kind: "command", payload: { sessionID, command: "boss", args, ancestors } };
        }
      }
      // Only genuine user prompts are user:true activity (revives a stopped
      // session); system/synthetic prompts never reach this arm.
      const base = { sessionID, user: true };
      return ancestors.length === 0
        ? { kind: "active", payload: base }
        : { kind: "active", payload: { ...base, ancestors } };
    }
    case "session.text.ended": {
      // A finished assistant text block = agent_text_output (the V1
      // message.part.updated assistant-text arm).
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      const text = stringOrUndefined(props.text);
      if (text === undefined || text.trim().length === 0) return undefined;
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
      return ancestors.length === 0
        ? { kind: "active", payload: { sessionID } }
        : { kind: "active", payload: { sessionID, ancestors } };
    }
    case "session.tool.input.started":
    case "session.tool.called": {
      // Remember the call's tool name: `session.tool.success` does not carry it.
      const props = asRecord(event.properties);
      rememberToolName(
        stringOrUndefined(props?.callID),
        stringOrUndefined(props?.name) ?? stringOrUndefined(props?.tool),
      );
      return undefined;
    }
    case "session.tool.success": {
      // A completed tool call is real progress (V1's completed tool part).
      // OpenBoss's own tool calls never count as resumed work.
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      const toolName = stringOrUndefined(props.tool) ?? recallToolName(stringOrUndefined(props.callID));
      if (
        toolName !== undefined &&
        (toolName === "boss" || toolName === "boss_stop" || toolName === "boss_progress")
      ) {
        return undefined;
      }
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
      const base = { sessionID, tool: true, ...(toolName !== undefined ? { toolName } : {}) };
      return ancestors.length === 0
        ? { kind: "active", payload: base }
        : { kind: "active", payload: { ...base, ancestors } };
    }
    case "session.step.failed":
    case "session.execution.failed": {
      // V2's failure event replaces V1's session.error/MessageAbortedError:
      // a user abort is still an abort, any other failure is a system notice.
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      const err = asRecord(props.error);
      const errName = err === undefined ? undefined : stringOrUndefined(err.name);
      if (errName === "MessageAbortedError") {
        return { kind: "abort", payload: { sessionID } };
      }
      return { kind: "systemNotice", payload: { sessionID, notice: boundDetail(errName) } };
    }
    case "session.model.switched":
    case "session.agent.switched":
      // Bookkeeping only: the model rides the next active frame via
      // modelFromEvent; no frame of its own.
      return undefined;
    case "session.created":
      return sessionInfoAction(event);
    case "session.updated":
      return sessionInfoAction(event);
    case "session.error": {
      // A user-initiated abort surfaces as session.error with
      // error.name === "MessageAbortedError" (e.g. OpenCode's abort button /
      // Esc). Any other error (provider auth, output length, API…) is a
      // system notice: report it so Center can surface it, but the session
      // is still running (it stays plain activity, no abort).
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      const err = asRecord(props.error);
      const errName = err === undefined ? undefined : stringOrUndefined(err.name);
      if (errName === "MessageAbortedError") {
        return { kind: "abort", payload: { sessionID } };
      }
      const detail = errName ?? stringOrUndefined(props.errorMessage);
      return { kind: "systemNotice", payload: { sessionID, notice: boundDetail(detail) } };
    }
    case "tui.command.execute": {
      // Official hook for a user slash command. /boss has its own semantics
      // handled by the text-part path; every other command is classified as
      // user.command_call (subfunctions.md 第二类). The matching raw text
      // part stays plain activity, so only this hook reports the command.
      const info = asRecord(event.properties?.info) ?? asRecord(event.properties);
      if (info === undefined) return undefined;
      const sessionID = stringOrUndefined(info.sessionID) ?? stringOrUndefined(info.sessionId);
      if (sessionID === undefined) return undefined;
      const raw = stringOrUndefined(info.input) ?? stringOrUndefined(info.command);
      if (raw === undefined) return undefined;
      const input = raw.trim();
      if (input.startsWith(BOSS_COMMAND_PREFIX)) return undefined;
      if (!input.startsWith("/")) return undefined;
      const [name, ...rest] = input.slice(1).split(/\s+/);
      const command = name ?? "command";
      const args = rest.join(" ").trim();
      const ancestors = await resolveAncestors(sessionID, getSession, chainCache);
      return ancestors.length === 0
        ? { kind: "command", payload: { sessionID, command, args: args || undefined } }
        : { kind: "command", payload: { sessionID, command, args: args || undefined, ancestors } };
    }
    case "permission.asked":
    case "permission.updated": {
      // A waiting user decision (authorization). Optional capability: only
      // the hosts that surface permission events report it. Skippability is
      // decided by the host system; when the event does not say, default to
      // not skippable (conservative — tells the user to act on it).
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      return { kind: "waitingDecision", payload: { sessionID, type: "authorization", skippable: false } };
    }
    case "session.status": {
      // status.type "idle" means the user stopped / the reply finished: the
      // session is quiet (idle) but NOT stopped — stop is an explicit user
      // action. "busy"/"retry" mean tools are running or waiting — not
      // speech — so don't count as activity either.
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      const status = asRecord(props.status);
      const statusType = status === undefined ? undefined : stringOrUndefined(status.type);
      return statusType === "idle" ? { kind: "idle", payload: { sessionID } } : undefined;
    }
    case "session.idle": {
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      return { kind: "idle", payload: { sessionID } };
    }
    case "session.deleted": {
      const props = asRecord(event.properties);
      const info = asRecord(props?.info);
      const sessionID = stringOrUndefined(info?.id);
      return sessionID === undefined ? undefined : { kind: "deleted", payload: { sessionID } };
    }
    case "message.removed":
    case "message.part.removed":
    case "session.diff":
    case "permission.replied":
    case "file.edited":
    case "file.watcher.updated":
    case "todo.updated":
    case "vcs.branch.updated":
    case "lsp.updated":
    case "lsp.client.diagnostics":
    case "installation.updated":
    case "installation.update-available":
    case "pty.created":
    case "pty.updated":
    case "pty.exited":
    case "pty.deleted":
    case "tui.prompt.append":
    case "tui.toast.show":
    case "server.instance.disposed":
    case "server.connected":
      // Either removal/idle/system noise — not activity.
      return undefined;
    default:
      // Unknown future event — treat as non-active so we don't spam
      // Center with phantom activity.
      return undefined;
  }
}

/** The message ID of a `message.updated` snapshot event, if it is one. Only
 *  message.updated carries info.id; tool parts / terminal events don't. Used
 *  by the (sessionID, messageID) dedup gate (复盘文档 §5), which must never
 *  swallow abort/idle/stop/deleted/command frames. */
function messageIDFromEvent(event: RawEvent): string | undefined {
  const type = baseEventType(event.type);
  if (type === "message.updated") {
    const info = asRecord(event.properties?.info);
    return stringOrUndefined(info?.id);
  }
  if (type === "message.part.updated") {
    const part = asRecord(event.properties?.part);
    return stringOrUndefined(part?.messageID) ?? stringOrUndefined(part?.id);
  }
  // V2 streaming family: dedup per family, like the V1 arms (text / tool /
  // command each keep their own key so one never swallows another).
  if (type === "session.prompt.admitted" || type === "session.prompted") {
    return stringOrUndefined(asRecord(event.properties)?.messageID);
  }
  if (type === "session.text.ended") {
    const props = asRecord(event.properties);
    return stringOrUndefined(props?.assistantMessageID) ?? stringOrUndefined(props?.textID);
  }
  if (type === "session.tool.success") {
    const props = asRecord(event.properties);
    return stringOrUndefined(props?.callID) ?? stringOrUndefined(props?.assistantMessageID);
  }
  return undefined;
}

/** Build the unified EYE→Center envelope for an action. sessionInfo never
 *  reaches here (it only primes the cache). `payload` is the withDir'd
 *  event payload (directory attached); the session title comes from the
 *  hook's cache and rides the envelope's sessionName (spec §二). */
function toEnvelope(
  action: EventAction,
  payload: ActivePayload,
  sessionName: string,
): UnifiedEnvelopeInput {
  const sessionID = action.payload.sessionID;
  const name = sessionName !== "" ? sessionName : undefined;
  const common = { sessionID, sessionName: name };
  switch (action.kind) {
    case "active": {
      const p = payload as ActivePayload;
      if (p.user === true) {
        return {
          ...common,
          event: {
            type: EVENT.UserTextInput,
            detail: {
              ...(p.model !== undefined ? { model: p.model } : {}),
              ...(p.directory !== undefined ? { directory: p.directory } : {}),
              ...(p.ancestors !== undefined ? { ancestors: p.ancestors } : {}),
            },
          },
        };
      }
      if (p.tool === true) {
        return {
          ...common,
          event: {
            type: EVENT.AgentToolCall,
            detail: {
              ...(p.toolName !== undefined ? { toolName: p.toolName } : {}),
              ...(p.model !== undefined ? { model: p.model } : {}),
              ...(p.directory !== undefined ? { directory: p.directory } : {}),
            },
          },
        };
      }
      return {
        ...common,
        event: {
          type: EVENT.AgentTextOutput,
          detail: {
            ...(p.model !== undefined ? { model: p.model } : {}),
            ...(p.directory !== undefined ? { directory: p.directory } : {}),
          },
        },
      };
    }
    case "sessionInfo":
      return {
        ...common,
        event: { type: EVENT.AgentTextOutput, detail: {} },
      };
    case "stop":
      return {
        ...common,
        event: {
          type: EVENT.SessionStop,
          detail: { ...(payload.directory !== undefined ? { directory: payload.directory } : {}) },
        },
      };
    case "abort":
      return {
        ...common,
        event: {
          type: EVENT.SessionAbort,
          detail: { ...(payload.directory !== undefined ? { directory: payload.directory } : {}) },
        },
      };
    case "idle":
      return {
        ...common,
        event: {
          type: EVENT.SessionIdle,
          detail: { ...(payload.directory !== undefined ? { directory: payload.directory } : {}) },
        },
      };
    case "deleted":
      return {
        ...common,
        event: {
          type: EVENT.SessionDeleted,
          detail: { ...(payload.directory !== undefined ? { directory: payload.directory } : {}) },
        },
      };
    case "command": {
      const p = payload as CommandPayload;
      return {
        ...common,
        event: {
          type: EVENT.UserCommand,
          detail: {
            command: p.command,
            ...(p.args !== undefined ? { args: p.args } : {}),
            ...(p.directory !== undefined ? { directory: p.directory } : {}),
            ...(p.ancestors !== undefined ? { ancestors: p.ancestors } : {}),
          },
        },
      };
    }
    case "systemNotice": {
      const p = payload as SystemNoticePayload;
      return {
        ...common,
        event: {
          type: EVENT.SystemNotice,
          detail: {
            ...(p.notice !== undefined ? { notice: p.notice } : {}),
            ...(p.directory !== undefined ? { directory: p.directory } : {}),
          },
        },
      };
    }
    case "waitingDecision": {
      const p = payload as WaitingDecisionPayload;
      return {
        ...common,
        event: {
          type: EVENT.WaitingDecision,
          detail: {
            // 旧 WaitingDecisionPayload.type (authorization|question) → 规范
            // detail.decisionType (authorize|question)。
            ...(p.type === "authorization" || p.type === "question"
              ? { decisionType: p.type === "authorization" ? ("authorize" as const) : ("question" as const) }
              : {}),
            ...(p.skippable !== undefined ? { skippable: p.skippable } : {}),
            ...(p.directory !== undefined ? { directory: p.directory } : {}),
          },
        },
      };
    }
  }
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  if (v === null || typeof v !== "object") return undefined;
  return v as Record<string, unknown>;
}

function stringOrUndefined(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function containsStandaloneStopMarker(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
  if (line.trim().toLowerCase() === BOSS_STOP_MARKER) return true;
  }
  return false;
}

/** Bounded, redaction-safe summary for system notices (kept short). */
function boundDetail(s: string | undefined, max = 200): string | undefined {
  if (s === undefined) return undefined;
  return s.length > max ? s.slice(0, max) + "…" : s;
}

/** Re-export for callers that want to mint their own envelopes. */
export type { Envelope, UnifiedEnvelope, UnifiedEnvelopeInput } from "./protocol.js";
