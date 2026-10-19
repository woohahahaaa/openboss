// OpenCode event hook → Center forwarding. This file plays the optional
// "translator" role from EYE/_Design Doc/Architecture.md §4.3: it converts OpenCode's raw
// hook events into the standard EYE event envelopes the manager forwards to
// Center (20260904-0920-communication-update-unified-message-format.md §二/§三).
// It is imported only by openboss-EYE.ts — never by the manager, and never by
// a sub-function.
//
// Ported from the legacy opencode bridge (removed). We decide which events
// represent session activity and forward them as EYE→Center events, and
// which represent the session going idle/stopped. Tool parts whose
// `tool === "boss_stop"` are
// skipped — that tool's own boss_stop event is the authoritative stop signal,
// and we don't want to double-count it as activity.

import { randomUUID } from "node:crypto";

import {
  EVENT,
  isReminderFingerprint,
  type AbortEventPayload,
  type ActivePayload,
  type AgentSystemInfoPayload,
  type CommandPayload,
  type DeletedEventPayload,
  type IdleEventPayload,
  type OCSession,
  type SessionInfoPayload,
  type UnifiedEnvelopeInput,
} from "./protocol.js";
import type { StopSuppressor } from "./stop-suppressor.js";

/** Field name for the session parent in Session; keeps it a single source. */
const BOSS_COMMAND_PREFIX = "/boss";
/** Single-line text markers that also signal a stop (tool-free fallback).
 *  The underscore form is canonical; the spaced form is accepted too.
 *  Matching is case-insensitive against a trimmed line. */
const BOSS_STOP_MARKERS = ["boss_stop", "boss stop"] as const;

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
  /** SDK session lookup, used to resolve a session's direct parent for
   *  active/command events. Optional: when absent, no parentSessionID is
   *  attached (Center falls back to its session polling). */
  getSession?: (id: string) => Promise<OCSession | undefined>;
  reminderTracker?: ReminderTracker;
  /** Whether this plugin instance owns the given session (the session's own
   *  host project matches this instance's). The host broadcasts every
   *  session's events to every plugin instance, so the project facts are only
   *  attached for sessions this instance owns. Absent → never attached. */
  ownsSession?: (sessionID: string) => Promise<boolean>;
  /** This instance's human-readable project name, attached to owned
   *  sessions' active frames so Center can fill the Session Sheet's
   *  projectName without waiting for a session poll. */
  projectName?: string;
  /** Throttle window for streaming activity frames, per session. Defaults to
   *  STREAM_ACTIVITY_THROTTLE_MS (5s); injectable for tests. */
  streamThrottleMs?: number;
  /** Clock for the stream throttle. Defaults to Date.now; injectable for tests. */
  now?: () => number;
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

/** An injected reminder still waiting for opencode to deliver it to the
 *  session (the turn is busy, the item sits in the inbox). */
interface PendingReminder {
  inboxID: string;
  at: number;
}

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
  /** sessionID -> the plugin's own injected reminder that opencode has not
   *  delivered yet. While one is outstanding a new reminder must not be
   *  queued: the backlog would land in a burst when the turn ends. */
  pendingReminderBySession: Map<string, PendingReminder>;
  lastPrune: number;
};

export interface ReminderTracker {
  register(sessionID: string, text: string): void;
  clear(sessionID: string): void;
  clearTerminal(sessionID: string): void;
  matches(event: RawEvent): boolean;
  resolvePending(sessionID: string, messageID: string, text: string | undefined): void;
  awaitPending(sessionID: string, messageID: string): Promise<boolean>;
  /** True when a reminder injected earlier is still waiting for opencode to
   *  deliver it (the session is busy). New reminders are skipped while true. */
  hasOutstandingReminder(sessionID: string): boolean;
}

/** How long a held user message waits for its own text part before being
 *  released as a genuine user message. Real messages' text parts always arrive
 *  within milliseconds; this is only a safety net for pathological agents. */
const HOLD_RESOLVE_MS = 2_000;
/** Memory guard for per-message classification records. */
const CLASSIFIED_TTL_MS = 60_000;
/** Memory guard for stale verification slots (a reminding episode is minutes). */
const SLOT_TTL_MS = 30 * 60_000;
/** How long an injected reminder may wait for delivery before the plugin stops
 *  treating it as outstanding (a turn that never ends, a cancelled inbox item).
 *  Comfortably longer than the quiet window so the normal cadence cannot trip it. */
const PENDING_REMINDER_TTL_MS = 10 * 60_000;
/** Prune the transient maps at most this often. */
const PRUNE_THROTTLE_MS = 1_000;
/** Memory guard for the V2 tool-name memo (one entry per in-flight tool call). */
const TOOL_NAME_CAP = 500;

/** Streaming activity throttle: during a long stream (text/reasoning deltas)
 *  the hook emits at most one lightweight activity frame per session per this
 *  window, so Center's activity clock (LastValidAt) stays fresh instead of
 *  going stale mid-reply — without one frame per delta. The frame carries no
 *  body: it is plain agent_text_output activity. */
export const STREAM_ACTIVITY_THROTTLE_MS = 5_000;

type ReminderGlobal = typeof globalThis & {
  __wogoReminderState?: ReminderState;
};

const reminderGlobal = globalThis as ReminderGlobal;
const newState = (): ReminderState => ({
  slotBySession: new Map(),
  classifiedByMessage: new Map(),
  heldByMessage: new Map(),
  pendingReminderBySession: new Map(),
  lastPrune: 0,
});
const sharedState = reminderGlobal.__wogoReminderState ?? (reminderGlobal.__wogoReminderState = newState());

export function makeReminderTracker(
  now: () => number = Date.now,
  state: ReminderState = sharedState,
): ReminderTracker {
  // The state object may predate this field (a shared object created by an
  // older plugin version) or be supplied by a host/test harness: create it on
  // demand instead of assuming the field exists.
  const pendingReminders = (): Map<string, PendingReminder> => {
    const existing = (state as { pendingReminderBySession?: Map<string, PendingReminder> }).pendingReminderBySession;
    if (existing !== undefined) return existing;
    const fresh = new Map<string, PendingReminder>();
    state.pendingReminderBySession = fresh;
    return fresh;
  };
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
    for (const [sid, rec] of pendingReminders()) {
      if (cutoff - rec.at >= PENDING_REMINDER_TTL_MS) pendingReminders().delete(sid);
    }
  };
  const classify = (messageID: string, kind: EchoKind): void => {
    state.classifiedByMessage.set(messageID, { kind, ts: now() });
  };
  // Remember the plugin's own injected reminder until opencode reports it
  // delivered (or cancelled): while one is outstanding the session is busy and
  // a second injection would only queue up a backlog that lands in a burst.
  const noteInjected = (sessionID: string, inboxID: string | undefined): void => {
    state.slotBySession.delete(sessionID);
    if (inboxID === undefined) return;
    pendingReminders().set(sessionID, { inboxID, at: now() });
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
      // Inbox delivery bookkeeping: clear the "waiting for delivery" mark once
      // opencode reports the plugin's own injected reminder delivered (or
      // cancelled). These events carry no activity and never produce a frame.
      if (event.type === "session.inbox.delivered" || event.type === "session.inbox.cancelled") {
        const data = asRecord(event.properties?.data);
        const inboxSessionID = stringOrUndefined(data?.sessionID);
        const inboxID = stringOrUndefined(data?.inboxID);
        if (inboxSessionID !== undefined && inboxID !== undefined) {
          const pending = pendingReminders().get(inboxSessionID);
          if (pending !== undefined && pending.inboxID === inboxID) {
            pendingReminders().delete(inboxSessionID);
          }
        }
        return false;
      }
      // V2 (opencode ≥ 2.0)：提醒注入经 session.prompt 落成一条真实的
      // session.inbox.enqueued（item.type=user），宿主把完整正文放在同一个
      // 事件里（item.payload.text），没有后续的正文分片事件。因此对 V2 直接
      // 精确比对正文：命中即回声（吞掉并清任务），不命中即真实用户输入。
      if (event.type === "session.inbox.enqueued") {
        const data = asRecord(event.properties?.data);
        const item = asRecord(data?.item);
        const inboxSessionID = stringOrUndefined(data?.sessionID);
        if (inboxSessionID === undefined || stringOrUndefined(item?.type) !== "user") return false;
        const text = stringOrUndefined(asRecord(item?.payload)?.text);
        const inboxID = stringOrUndefined(data?.inboxID);
        // 指纹判定（头+尾标记）：跨实例一致，不需要核验槽——多工作区宿主里
        // 每个插件实例都能独立认出提醒回声并吞掉。先于正文精确比对。
        if (isReminderFingerprint(text)) {
          noteInjected(inboxSessionID, inboxID);
          return true;
        }
        const expected = state.slotBySession.get(inboxSessionID);
        if (expected === undefined) return false;
        if (text !== expected) return false;
        noteInjected(inboxSessionID, inboxID);
        return true;
      }
      const info = asRecord(event.properties?.info);
      const part = asRecord(event.properties?.part);
      const sessionID = stringOrUndefined(info?.sessionID) ?? stringOrUndefined(part?.sessionID);
      if (sessionID === undefined) return false;
      const messageID = stringOrUndefined(info?.id) ?? stringOrUndefined(part?.messageID);

      // 已分类为回声的消息：其所有事件（updated/text part/tool part）一律吞掉。
      if (messageID !== undefined && state.classifiedByMessage.get(messageID)?.kind === "echo") {
        return true;
      }

      const isTextPart = event.type === "message.part.updated"
        && stringOrUndefined(part?.type) === "text";
      const isUser = event.type === "message.updated" && stringOrUndefined(info?.role) === "user";
      const toolState = asRecord(part?.state);
      const isTool = event.type === "message.part.updated" && stringOrUndefined(part?.tool) !== undefined && stringOrUndefined(toolState?.status) === "completed";

      if (isTextPart) {
        const text = stringOrUndefined(part?.text);
        // 指纹判定：V1 正文分片同样按头尾标记独立认回声（跨实例、免核验槽）。
        if (isReminderFingerprint(text)) {
          if (messageID !== undefined) classify(messageID, "echo");
          state.slotBySession.delete(sessionID);
          return true;
        }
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
    hasOutstandingReminder(sessionID) {
      prune();
      return pendingReminders().has(sessionID);
    },
  };
}

export type EventAction =
  | { kind: "active"; payload: ActivePayload }
  // Streaming activity (text/reasoning delta): a lightweight agent_text_output
  // frame throttled per session (STREAM_ACTIVITY_THROTTLE_MS) so a long stream
  // keeps Center's activity clock fresh. Never deduped by message ID — the
  // throttle is the rate limit — and never revives a stopped session.
  | { kind: "stream"; payload: ActivePayload }
  | { kind: "sessionInfo"; payload: SessionInfoPayload }
  // sourceMessageID, when present, is the message whose text part carried the
  // stop marker. It lets the event hook avoid treating that same message's
  // message.updated (role=user) as a genuine new user message that revives the
  // stop — it is semantically the stop itself, not a resume.
  | { kind: "stop"; payload: ActivePayload; sourceMessageID?: string }
  | { kind: "abort"; payload: AbortEventPayload }
  | { kind: "idle"; payload: IdleEventPayload }
  | { kind: "deleted"; payload: DeletedEventPayload }
  | { kind: "command"; payload: CommandPayload }
  // System notice (failed turn / provider error): reported as
  // agent_system_info — log-only on Center's side. Never counts as activity
  // (no quiet-clock refresh, no reminder-count reset) and never revives.
  | { kind: "system"; payload: AgentSystemInfoPayload };

/** True when the event is a genuine user message (revives a stopped session). */
function isUserMessage(event: RawEvent): boolean {
  if (event.type !== "message.updated") return false;
  const info = asRecord(event.properties?.info);
  if (info === undefined) return false;
  return stringOrUndefined(info.role) === "user";
}

/** The message ID of a user message.updated event, if it is one. */
function userMessageID(event: RawEvent): string | undefined {
  if (event.type !== "message.updated") return undefined;
  const info = asRecord(event.properties?.info);
  if (info === undefined) return undefined;
  if (stringOrUndefined(info.role) !== "user") return undefined;
  return stringOrUndefined(info.id);
}

/** True when the event is a genuine user input on either vocabulary: V1
 *  message.updated (role=user) or V2 session.inbox.enqueued whose item is a
 *  user turn. Both must be able to revive a suppressed (stopped) session. */
function isUserInput(event: RawEvent): boolean {
  if (isUserMessage(event)) return true;
  if (event.type === "session.inbox.enqueued") {
    const item = asRecord(v2Data(event)?.item);
    return stringOrUndefined(item?.type) === "user";
  }
  return false;
}

/** The "providerID/modelID" model carried by the event's own message info
 *  (V1) or data (V2), when it has one — the source of truth, so the freshest
 *  model always wins over the cached session one. V1 message.model is
 *  `{providerID, modelID}`; V2 session.step.started is `{providerID, id}`. */
function modelFromEvent(event: RawEvent): string | undefined {
  const info = asRecord(event.properties?.info);
  const infoModel = asRecord(info?.model);
  if (infoModel !== undefined) {
    const provider = stringOrUndefined(infoModel.providerID);
    const modelID = stringOrUndefined(infoModel.modelID) ?? stringOrUndefined(infoModel.id);
    if (provider !== undefined && modelID !== undefined) return `${provider}/${modelID}`;
  }
  // V2 (opencode ≥ 2.0): `session.step.started` carries the model under
  // properties.data.model as { id, providerID }.
  const v2Model = asRecord(v2Data(event)?.model);
  if (v2Model !== undefined) {
    const provider = stringOrUndefined(v2Model.providerID);
    const modelID = stringOrUndefined(v2Model.id) ?? stringOrUndefined(v2Model.modelID);
    if (provider !== undefined && modelID !== undefined) return `${provider}/${modelID}`;
  }
  return undefined;
}

export function makeEventHook(deps: EventHookDeps): (input: { event: unknown }) => Promise<void> {
  const { send, suppressor, directory, getSession, reminderTracker, ownsSession, projectName } = deps;
  const streamThrottleMs = deps.streamThrottleMs ?? STREAM_ACTIVITY_THROTTLE_MS;
  const now = deps.now ?? Date.now;
  const withDir = <P extends { sessionID: string }>(payload: P): P => ({
    ...payload,
    directory,
  });
  // Per-session cache of the host's own hierarchy facts (immediate parent ID
   // and record-update time), resolved once per session for the active/command
   // frames. Bounded like the other per-session caches (personal-machine scale).
  const selfMetaCache = new Map<string, SessionMeta>();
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
  // 系统信息（失败回合的 agent_system_info）独立成族：同一条消息可能先有
  // 文本分片 active 帧、后有报错快照，两者不能互相吞（否则报错不再被记录）。
  const reportedSystemIDs = new Map<string, boolean>();
  // Per-session timestamp of the last streaming activity frame sent
  // (STREAM_ACTIVITY_THROTTLE_MS window). Stream frames deliberately stay out
  // of the (sessionID, messageID) dedup maps: they are rate-limited by this
  // clock instead, so the completed-text frame of the same message is never
  // swallowed by its own stream frames (and vice versa).
  const streamFrameAtBySession = new Map<string, number>();
  // V2 (opencode ≥ 2.0) tool events carry no tool name: only
  // session.tool.input.started does. Remember it keyed by (sessionID, callID)
  // so the called/success/failed frame can name the tool; bounded so it cannot
  // grow without limit. Entries are dropped once the call succeeds/fails.
  const toolNameByCall = new Map<string, string>();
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

  // Per-session ownership cache (true = this instance owns the session and may
  // stamp its project name). Resolved once per session via the host lookup, so
  // the hot path stays O(1) after the first event.
  const projectOwnedCache = new Map<string, boolean>();
  /** Attach this instance's project name to an active payload, but only for
   *  sessions this instance owns: the host broadcasts every session's events
   *  to every plugin instance, and a foreign instance's project name would
   *  mislabel the session. */
  const attachProject = async (p: ActivePayload): Promise<void> => {
    if (projectName === undefined || projectName === "" || ownsSession === undefined) return;
    const cached = projectOwnedCache.get(p.sessionID);
    if (cached !== undefined) {
      if (cached) p.projectName = projectName;
      return;
    }
    let owned = false;
    try {
      owned = await ownsSession(p.sessionID);
    } catch {
      owned = false;
    }
    projectOwnedCache.set(p.sessionID, owned);
    if (owned) p.projectName = projectName;
  };

  return async ({ event }) => {
    try {
      const rawEvent = event as RawEvent;
      const reminderEvent = reminderTracker?.matches(rawEvent) ?? false;
      const action = eventActionFor(event as RawEvent, toolNameByCall);
      if (action === undefined) return;
      // Attach the host's own hierarchy facts (direct parent + record-update
      // time) to active/command/stream frames so Center can rebuild the session
      // tree from the upward link and arbitrate conflicts by updatedAt.
      if (action.kind === "active" || action.kind === "command" || action.kind === "stream") {
        const meta = await resolveSelfMeta(action.payload.sessionID, getSession, selfMetaCache);
        if (meta.parentID !== undefined) action.payload.parentSessionID = meta.parentID;
        if (meta.updatedAt !== undefined) action.payload.updatedAt = meta.updatedAt;
      }
      const payload = withDir(action.payload);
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
      if ((action.kind === "active" || action.kind === "stream") && suppressor.isSuppressed(payload.sessionID)) {
        // Session is suppressed (stopped): only a genuine new user message may
        // revive it. Everything else (assistant message updates, text parts,
        // streaming deltas, session.status busy, session.compacted,
        // command.executed…) is the agent's own wrap-up and is dropped —
        // indefinitely, until the user speaks again.
        if (isUserInput(event as RawEvent)) {
          // A user message whose own text part carried the stop marker is the
          // stop, not a resume — keep it suppressed. Any other user message
          // (a new message ID) is a genuine new input and revives the session.
          // V2's session.inbox.enqueued(user) has no messageID, so it always
          // counts as fresh input.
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
      // 吞掉后续工具行（Agent 调用其他工具）或用户活动行（用户输入）。
      // stream（流式活动帧）不走这层去重：它由下面的时间节流限速，且不能
      // 占用 (sessionID, messageID) —— 否则同一消息的 completed 文本帧会被
      // 自己的流式帧吃掉。system（报错系统信息）也按消息去重，但用独立一族：
      // 一条失败消息的多次 message.updated 快照只报一条 agent_system_info，
      // 且不与同一消息的文本/工具帧互相吞。
      if (action.kind === "active" || action.kind === "command" || action.kind === "system") {
        const mid = messageIDFromEvent(rawEvent);
        if (mid !== undefined) {
          const key = payload.sessionID + ":" + mid;
          const dedup =
            action.kind === "command"
              ? reportedCommandIDs
              : action.kind === "system"
                ? reportedSystemIDs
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
      if (action.kind === "stream") {
        // 流式活动帧节流：每个会话每 STREAM_ACTIVITY_THROTTLE_MS 至多一条
        // （默认 5s）。长流式期间 Center 的 LastValidAt 不再陈旧，也就不会
        // 在整块文本落地前误报静默；帧不带正文，只是活动刷新。
        const last = streamFrameAtBySession.get(payload.sessionID);
        const ts = now();
        if (last !== undefined && ts - last < streamThrottleMs) return;
        streamFrameAtBySession.set(payload.sessionID, ts);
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
        // agent's wrap-up so it can't count as new activity, and do not mark
        // the session stopped on its own.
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
      if (action.kind === "active" || action.kind === "stream") {
        // Every activity event carries the session title and model when the
        // host knows them, so Center refreshes both on every event instead of
        // waiting for the next session.created. The model comes from the
        // event's own message first (freshest), the session object as a
        // fallback.
        const active = payload as ActivePayload;
        await attachName(active);
        await attachModel(active, modelFromEvent(rawEvent));
        await attachProject(active);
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

/** The host's own hierarchy facts for one session: its direct parent (the
 *  upward link, read from the host's `parentID` field and emitted as
 *  `parentSessionID`) and the host's record-update time, used by Center to
 *  rebuild the session tree and arbitrate parent/child conflicts. */
interface SessionMeta {
  parentID?: string;
  updatedAt?: number;
}

/** Resolve (and cache) a session's own direct parent ID and record-update
 *  time via one host lookup. A session without a parent caches an empty meta
 *  so the class of roots costs one lookup total, not one per event. */
async function resolveSelfMeta(
  startID: string,
  getSession: ((id: string) => Promise<OCSession | undefined>) | undefined,
  cache: Map<string, SessionMeta>,
): Promise<SessionMeta> {
  if (getSession === undefined) return {};
  const cached = cache.get(startID);
  if (cached !== undefined) return cached;
  let meta: SessionMeta = {};
  try {
    const sess = await getSession(startID);
    if (sess !== undefined) {
      if (typeof sess.parentID === "string" && sess.parentID !== "") meta.parentID = sess.parentID;
      if (typeof sess.updatedAt === "number") meta.updatedAt = sess.updatedAt;
    }
  } catch {
    meta = {};
  }
  cache.set(startID, meta);
  return meta;
}

/** Sessions carry their title in the Session object attached to
 *  session.created/session.updated (V1, `properties.info`) or flat under
 *  `properties.data` (V2, `{ sessionID, title, parentID? }`). Forward it so
 *  Center can show the name without a slow per-session lookup. Deliberately
 *  synchronous: no extra SDK calls on this hot path. */
function sessionInfoAction(event: RawEvent): EventAction | undefined {
  const info = asRecord(event.properties?.info) ?? v2Data(event);
  if (info === undefined) return undefined;
  const sessionID = stringOrUndefined(info.id) ?? stringOrUndefined(info.sessionID);
  if (sessionID === undefined) return undefined;
  const title = typeof info.title === "string" && info.title.length > 0 ? info.title : undefined;
  if (title === undefined) return undefined;
  return { kind: "sessionInfo", payload: { sessionID, title } };
}

/** Classify an event as activity, a stop, or neither. The direct parent is
 *  attached uniformly afterwards by resolveSelfMeta (one cached host lookup
 *  per session), so classification itself makes no SDK calls. */
function eventActionFor(
  event: RawEvent,
  toolNameByCall: Map<string, string>,
): EventAction | undefined {
  switch (event.type) {
    case "message.updated": {
      const info = asRecord(event.properties?.info);
      if (info === undefined) return undefined;
      const sessionID = stringOrUndefined(info.sessionID);
      if (sessionID === undefined) return undefined;
      const role = stringOrUndefined(info.role);
      if (role !== "user" && role !== "assistant") return undefined;
      if (role === "assistant") {
        const err = asRecord(info.error);
        if (err !== undefined) {
          if (stringOrUndefined(err.name) === "MessageAbortedError") {
            return { kind: "abort", payload: { sessionID } };
          }
          // A failed turn (the assistant record carries an error) is a system
          // notice, not output: agent_system_info is log-only on Center's side
          // and must not refresh the quiet clock or reset the reminder episode
          // — a stuck session keeps counting reminders until it exhausts them.
          return { kind: "system", payload: { sessionID, ...errorFacts(err) } };
        }
        // Assistant replies are plain activity (agent_text_output): they prove
        // the session is alive and keep the quiet clock honest, without the
        // user/revive semantics. The (sessionID, messageID) dedup gate below
        // swallows snapshot refreshes of the same message.
        return { kind: "active", payload: { sessionID } };
      }
      // Only genuine user messages are reported as activity (user:true).
      // 注意：非 boss 的斜杠命令（/compact 等）不再单独分类，统归用户输入；
      // 能通过 tui.command.execute 识别就报成用户输入，识别不了就当普通文本。
      return { kind: "active", payload: { sessionID, user: true } };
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
        const base = { sessionID, tool: true, toolName: stringOrUndefined(part.tool) };
        return { kind: "active", payload: base };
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
            // Agent 侧文字停止兜底：单独一行 boss_stop 与用户侧同一语义，
            // 只是发起方是 Agent 自己。
            if (containsStandaloneStopMarker(text)) {
              return { kind: "stop", payload: { sessionID } };
            }
            return { kind: "active", payload: { sessionID } };
          }
        }
        // V1 流式中的文本分片（state 缺失或非 completed）：按节流报一条轻量
        // 活动帧，长流式期间 Center 的活动时钟不再陈旧。完成态照旧走上面。
        if (st === undefined || stringOrUndefined(st.status) !== "completed") {
          if (stringOrUndefined(part.text) !== undefined) {
            return { kind: "stream", payload: { sessionID } };
          }
        }
        return undefined;
      }
      // V1 推理（reasoning）分片：与文本分片同属「模型正在输出」，按节流报
      // 轻量活动帧；推理没有用户侧，无需 role 判别。
      if (stringOrUndefined(part.type) === "reasoning") {
        if (stringOrUndefined(part.text) !== undefined) {
          return { kind: "stream", payload: { sessionID } };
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
            return { kind: "command", payload: { sessionID, command: "boss", args } };
          }
        }
        // 非 boss 斜杠命令（/compact 等）不再单独分类：宿主不投递
        // tui.command.execute 时用户消息也没有文本分片，能识别就归用户输入，
        // 识别不了就当普通 / 开头文本，不额外上报以免误判。
        return undefined;
      }
      return undefined;
    }
    case "session.created":
      return sessionInfoAction(event);
    case "session.updated":
      return sessionInfoAction(event);
    case "session.error": {
      // A user-initiated abort surfaces as session.error with
      // error.name === "MessageAbortedError" (e.g. OpenCode's abort button /
      // Esc). Any other error (provider auth, output length, API…) is a
      // system notice — agent_system_info, log-only: Center sees the session
      // but the notice neither refreshes the quiet clock nor resets the
      // reminder episode (a failing session is stuck, not working).
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID) ?? v2SessionID(event);
      if (sessionID === undefined) return undefined;
      const err = asRecord(props.error) ?? asRecord(asRecord(props.data)?.error);
      const errName = err === undefined ? undefined : stringOrUndefined(err.name);
      if (errName === "MessageAbortedError") {
        return { kind: "abort", payload: { sessionID } };
      }
      return { kind: "system", payload: { sessionID, ...errorFacts(err) } };
    }
    case "tui.command.execute": {
      // Official hook for a user slash command. /boss has its own semantics
      // handled by the text-part path; every other command is plain user
      // input now: the user side distinguishes only boss calls from input
      // (subfunctions.md 第二类 collapsed into 用户输入). The matching raw
      // text part stays plain activity, so only this hook reports it.
      const info = asRecord(event.properties?.info) ?? asRecord(event.properties);
      if (info === undefined) return undefined;
      const sessionID = stringOrUndefined(info.sessionID) ?? stringOrUndefined(info.sessionId);
      if (sessionID === undefined) return undefined;
      const raw = stringOrUndefined(info.input) ?? stringOrUndefined(info.command);
      if (raw === undefined) return undefined;
      const input = raw.trim();
      if (input.startsWith(BOSS_COMMAND_PREFIX)) return undefined;
      if (!input.startsWith("/")) return undefined;
      return { kind: "active", payload: { sessionID, user: true } };
    }
    case "permission.asked": {
      // V2 (opencode ≥ 2.0) name that used to be treated as a waiting user
      // decision; the V1 host vocabulary used permission.updated, which 2.0.18
      // never emits. A permission wait is now ordinary agent activity, not a
      // distinct state, so it is reported as plain activity.
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      return { kind: "active", payload: { sessionID } };
    }
    case "permission.updated": {
      // A permission wait (authorization) is ordinary agent activity now: no
      // distinct waiting state exists, so it is reported as plain activity.
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID);
      if (sessionID === undefined) return undefined;
      return { kind: "active", payload: { sessionID } };
    }
    case "session.status": {
      // status.type "idle" means the user stopped / the reply finished: the
      // session is quiet (idle) but NOT stopped — stop is an explicit user
      // action. "busy"/"retry" mean tools are running or waiting — not
      // speech — so don't count as activity either.
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID) ?? v2SessionID(event);
      if (sessionID === undefined) return undefined;
      const status = asRecord(props.status) ?? asRecord(asRecord(props.data)?.status);
      const statusType = status === undefined ? undefined : stringOrUndefined(status.type);
      return statusType === "idle" ? { kind: "idle", payload: { sessionID } } : undefined;
    }
    case "session.idle": {
      const props = asRecord(event.properties);
      if (props === undefined) return undefined;
      const sessionID = stringOrUndefined(props.sessionID) ?? v2SessionID(event);
      if (sessionID === undefined) return undefined;
      return { kind: "idle", payload: { sessionID } };
    }
    case "session.deleted": {
      const props = asRecord(event.properties);
      const info = asRecord(props?.info) ?? asRecord(asRecord(props?.data)?.info);
      const sessionID =
        stringOrUndefined(props?.sessionID)
        ?? stringOrUndefined(info?.id)
        ?? stringOrUndefined(asRecord(props?.data)?.sessionID);
      return sessionID === undefined ? undefined : { kind: "deleted", payload: { sessionID } };
    }
    // ---- OpenCode 2.x V2 事件（opencode ≥ 2.0 事件流，扁平 `data` 结构，
    //      sessionID / tool / title 挂在 data 下；SDK 类型里带 `.next.` 前缀，
    //      实际运行时不带）。这些是 V2 的活动/信息事件，V1 的 message.* 在
    //      V2 宿主上不再投递，缺了它们 session 永远进不了 sheet。
    case "session.text.ended": {
      // V2 助手文本块结束：data.text 带完整正文。单独一行 boss_stop 是
      // Agent 侧的文字停止兜底（与用户侧同一标记语义）。
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      const text = stringOrUndefined(v2Data(event)?.text);
      if (text !== undefined && containsStandaloneStopMarker(text)) {
        return { kind: "stop", payload: { sessionID } };
      }
      return { kind: "active", payload: { sessionID } };
    }
    case "session.step.started":
    case "session.step.ended":
    case "session.text.started":
    case "session.reasoning.started":
    case "session.reasoning.ended":
    case "session.execution.started": {
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      return { kind: "active", payload: { sessionID } };
    }
    // V2 流式增量（opencode ≥ 2.0）：文本/推理分片每几毫秒一条，按节流报
    // 轻量活动帧（不落正文）。SDK 类型名带 `.next.` 前缀，运行时不带，两种
    // 拼法都认，避免宿主版本差异丢帧。
    case "session.text.delta":
    case "session.next.text.delta":
    case "session.reasoning.delta":
    case "session.next.reasoning.delta": {
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      return { kind: "stream", payload: { sessionID } };
    }
    // V2 的通用部件增量（message.part.delta，流式优化：整块 Part 更新被换成
    // 轻量 delta）。只把内容字段（text / reasoning）算作 Agent 输出；工具入参
    // 等其它字段照旧跳过（工具工作中不刷新活动，静默照常累积）。
    case "message.part.delta": {
      const data = v2Data(event);
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      const field = stringOrUndefined(data?.field);
      if (field === "text" || field === "reasoning") {
        return { kind: "stream", payload: { sessionID } };
      }
      return undefined;
    }
    case "session.execution.succeeded": {
      // V2 回合结束信号（opencode ≥ 2.0）：模型答复完毕 / 用户停下。语义等同
      // V1 的 session.idle——安静（idle）但**不是** stop（stop 是显式动作）。
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      return { kind: "idle", payload: { sessionID } };
    }
    case "session.execution.interrupted": {
      // 用户主动打断 → abort；其余原因（系统/超时/工具失败等）按正常回合结束
      // 处理为 idle，避免把非用户打断误报成 abort。
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      const reason = stringOrUndefined(v2Data(event)?.reason);
      return reason === "user"
        ? { kind: "abort", payload: { sessionID } }
        : { kind: "idle", payload: { sessionID } };
    }
    case "session.execution.failed": {
      // 回合以失败收场（V2）：和 session.error 同语义——系统信息，不是活动。
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      return { kind: "system", payload: { sessionID, ...errorFacts(asRecord(v2Data(event)?.error)) } };
    }
    case "session.tool.input.started": {
      // V2（opencode ≥ 2.0）里**唯一**带工具名的事件：data.name。called /
      // success / failed 只有 call id，没有名字。记下 (sessionID, callID) →
      // name 供后续帧取用；本事件本身不发帧。
      const data = v2Data(event);
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      const callID = stringOrUndefined(data?.id) ?? stringOrUndefined(data?.callID);
      const name = stringOrUndefined(data?.name);
      if (callID !== undefined && name !== undefined) {
        const key = sessionID + ":" + callID;
        toolNameByCall.set(key, name);
        if (toolNameByCall.size > TOOL_NAME_CAP) {
          const oldest = toolNameByCall.keys().next().value;
          if (oldest !== undefined) toolNameByCall.delete(oldest);
        }
      }
      return undefined;
    }
    case "session.tool.called":
    case "session.tool.success":
    case "session.tool.failed": {
      const data = v2Data(event);
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      const callID = stringOrUndefined(data?.id) ?? stringOrUndefined(data?.callID);
      const memoKey = callID !== undefined ? sessionID + ":" + callID : undefined;
      const remembered = memoKey !== undefined ? toolNameByCall.get(memoKey) : undefined;
      // 与 V1 的 boss 工具规则一致：OpenBoss 自己的工具不计为 resumed work。
      const toolName = stringOrUndefined(data?.tool) ?? stringOrUndefined(data?.name) ?? remembered;
      // 调用落定时释放记忆，避免 map 无界增长。
      if (memoKey !== undefined && (event.type === "session.tool.success" || event.type === "session.tool.failed")) {
        toolNameByCall.delete(memoKey);
      }
      if (toolName !== undefined && (toolName === "boss" || toolName === "boss_stop" || toolName === "boss_progress"))
        return undefined;
      const base = { sessionID, tool: true, toolName };
      return { kind: "active", payload: base };
    }
    case "session.renamed": {
      const data = v2Data(event);
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      const title = typeof data?.title === "string" && data.title.length > 0 ? data.title : undefined;
      if (title === undefined) return undefined;
      return { kind: "sessionInfo", payload: { sessionID, title } };
    }
    case "session.inbox.enqueued": {
      // V2 真实用户消息：data.item = {type:"user", payload:{text}, delivery}。
      // 这是 2.x 上真正的用户输入事件，必须以 user:true 上报（恢复 revive /
      // reset 语义）；非 user 的 enqueue（steer/系统项）仍是噪音。
      const item = asRecord(v2Data(event)?.item);
      const sessionID = v2SessionID(event);
      if (sessionID === undefined || stringOrUndefined(item?.type) !== "user") return undefined;
      // 用户侧文字停止兜底：正文里单独一行 boss_stop 即视为停止。
      const text = stringOrUndefined(asRecord(item?.payload)?.text);
      if (text !== undefined && containsStandaloneStopMarker(text)) {
        return { kind: "stop", payload: { sessionID } };
      }
      return { kind: "active", payload: { sessionID, user: true } };
    }
    case "session.forked": {
      // 分叉出子会话：Center 只有从活动帧才认识一个新会话存在（"进 sheet"），
      // 因此把子会话 id 作为活动上报，其后续事件照常流转。帧的 detail 只带
      // 直系父会话（parentSessionID），由通用的 self-meta 解析补齐；不再走祖先链。
      const sessionID = v2SessionID(event);
      if (sessionID === undefined) return undefined;
      return { kind: "active", payload: { sessionID } };
    }
    case "session.usage.updated":
    case "session.metadata.updated":
    case "session.instructions.updated":
    case "session.inbox.delivered":
      // 用量/元数据/收件箱噪音——不是活动。
      return undefined;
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
 *  swallow abort/idle/stop/deleted/command frames. Also handles the V2
 *  (opencode ≥ 2.0) event vocabulary: those events are flat `{ id, data }`
 *  records whose dedup key is `data.assistantMessageID` (or `data.callID` for
 *  tool events) — the V1 messageID equivalent. */
function messageIDFromEvent(event: RawEvent): string | undefined {
  if (event.type === "message.updated") {
    const info = asRecord(event.properties?.info);
    return stringOrUndefined(info?.id);
  }
  if (event.type === "message.part.updated") {
    const part = asRecord(event.properties?.part);
    return stringOrUndefined(part?.messageID) ?? stringOrUndefined(part?.id);
  }
  const data = v2Data(event);
  if (data !== undefined) {
    // 工具家族按"调用 id"（data.id）去重，而不是 assistantMessageID：一条
    // assistant 消息可以发起多个工具调用，若共用 assistantMessageID，后到的
    // 工具行会被先到的吞掉（2.x 实测 bug）。文本 / step 家族仍按
    // assistantMessageID 去重。
    if (event.type.startsWith("session.tool.")) {
      return stringOrUndefined(data?.id) ?? stringOrUndefined(data?.callID);
    }
    return (
      stringOrUndefined(data?.inboxID)
      ?? stringOrUndefined(data?.callID)
      ?? stringOrUndefined(data?.assistantMessageID)
      ?? stringOrUndefined(data?.messageID)
    );
  }
  return undefined;
}

/** The `data` record of a V2 (opencode ≥ 2.0) event. V2 events are emitted
 *  flat as `{ type, id, data, … }` and the openboss-EYE.ts `toV1Event`
 *  normalizer wraps the trailing fields under `properties`, so the sessionID
 *  / tool / title live at `properties.data.*`. */
function v2Data(event: RawEvent): Record<string, unknown> | undefined {
  const data = asRecord(event.properties?.data);
  if (data !== undefined) return data;
  // SDK 类型描写的形态：`{ type, properties: { sessionID, … } }`，sessionID
  // 直接挂在 properties 上。两种都认，避免宿主版本差异。
  return asRecord(event.properties);
}

/** The sessionID of a V2 event, read from its `data.sessionID`. */
function v2SessionID(event: RawEvent): string | undefined {
  const data = v2Data(event);
  if (data === undefined) return undefined;
  return stringOrUndefined(data?.sessionID) ?? stringOrUndefined(data?.sessionId);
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
  const project = (payload as ActivePayload).projectName;
  const common = {
    sessionID,
    sessionName: name,
    ...(project !== undefined && project !== "" ? { projectName: project } : {}),
  };
  switch (action.kind) {
    case "active":
    case "stream": {
      // stream frames are always the plain agent_text_output shape: they only
      // refresh activity (LastValidAt / reminder count) and never carry the
      // user/revive or tool semantics.
      const p = payload as ActivePayload;
      if (action.kind === "active" && p.user === true) {
        return {
          ...common,
          event: {
            type: EVENT.UserTextInput,
            detail: {
              ...(p.model !== undefined ? { model: p.model } : {}),
              ...(p.directory !== undefined ? { directory: p.directory } : {}),
              ...(p.parentSessionID !== undefined ? { parentSessionID: p.parentSessionID } : {}),
              ...(p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}),
            },
          },
        };
      }
      if (action.kind === "active" && p.tool === true) {
        return {
          ...common,
          event: {
            type: EVENT.AgentToolCall,
            detail: {
              ...(p.toolName !== undefined ? { toolName: p.toolName } : {}),
              ...(p.model !== undefined ? { model: p.model } : {}),
              ...(p.directory !== undefined ? { directory: p.directory } : {}),
              ...(p.parentSessionID !== undefined ? { parentSessionID: p.parentSessionID } : {}),
              ...(p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}),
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
            ...(p.parentSessionID !== undefined ? { parentSessionID: p.parentSessionID } : {}),
            ...(p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}),
          },
        },
      };
    }
    case "system": {
      const p = action.payload;
      return {
        ...common,
        event: {
          type: EVENT.AgentSystemInfo,
          detail: {
            ...(p.reason !== undefined ? { reason: p.reason } : {}),
            ...(p.message !== undefined ? { message: p.message } : {}),
            ...(payload.directory !== undefined ? { directory: payload.directory } : {}),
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
      // Explicit stop (boss_stop tool, /boss stop, or the stop marker) is the
      // boss_stop event: Center treats it as a boss tool call.
      return {
        ...common,
        event: {
          type: EVENT.BossStop,
          detail: {
            requestID: randomUUID(),
            ...(payload.directory !== undefined ? { directory: payload.directory } : {}),
          },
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
            ...(p.parentSessionID !== undefined ? { parentSessionID: p.parentSessionID } : {}),
            ...(p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}),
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

/** Short reason/message pair of a host error object, for an agent_system_info
 *  frame. Only strings are forwarded (never raw payloads); Center truncates
 *  again before logging. */
function errorFacts(err: unknown): { reason?: string; message?: string } {
  const rec = asRecord(err);
  if (rec === undefined) return {};
  const reason = stringOrUndefined(rec.name) ?? stringOrUndefined(rec.type);
  const message = stringOrUndefined(rec.message);
  return {
    ...(reason !== undefined ? { reason } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function containsStandaloneStopMarker(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const normalized = line.trim().toLowerCase();
    if (BOSS_STOP_MARKERS.some((marker) => marker === normalized)) return true;
  }
  return false;
}

/** Re-export for callers that want to mint their own envelopes. */
export type { Envelope, UnifiedEnvelope, UnifiedEnvelopeInput } from "./protocol.js";
