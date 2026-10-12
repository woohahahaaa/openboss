// Minimal structural view of the DeepSeek Harness (dsh) plugin context the
// EYE uses. Kept local — no @deepseek-ai imports — so the package typechecks,
// tests and bundles standalone; every shape mirrors the dsh 0.2 public API
// (packages/core/agent, packages/core/session, packages/core/tools,
// packages/llm message.ts). Unknown extra fields are ignored at runtime.

/** SessionHeader subset (dsh-session). */
export interface DshSessionHeader {
  readonly id: string;
  /** Unix epoch milliseconds when the session was created. */
  readonly createdAt: number;
  /** Absolute working directory the session was created in (if any). */
  readonly cwd?: string;
  /** The session this one was forked from (seed lineage), if any. */
  readonly parentSession?: string;
  readonly isSeeded: boolean;
}

/** One durable SessionEvent envelope (data is the type-specific payload). */
export interface DshSessionEvent {
  readonly type: string;
  readonly seq: number;
  /** Unix epoch milliseconds. */
  readonly time: number;
  readonly data: Record<string, unknown>;
}

/** Live Session handle subset. */
export interface DshSession {
  readonly id: string;
  readonly header: DshSessionHeader;
  readonly seq: number;
  /**
   * Immutable snapshot of a half-open event range (defaults: whole log).
   * Deprecated for new first-party calls inside the dsh repository; used here
   * once per session to seed the title cache for sessions that already
   * existed before the plugin mounted.
   */
  snapshotEvents(fromSeq?: number, toSeqExclusive?: number): readonly DshSessionEvent[];
}

export type DshAgentStatus = "idle" | "running";

/** One model-facing content block; only text blocks matter to the EYE. */
export interface DshContentBlock {
  readonly type: string;
  readonly text?: string;
}

/** Identified user-role message (dsh-llm message.ts). */
export interface DshUserMessage {
  readonly id: string;
  readonly role: "user";
  readonly content: readonly DshContentBlock[];
  readonly source: { readonly kind: string; readonly [key: string]: unknown };
}

/** Live Agent handle subset (`ctx.agents`). */
export interface DshAgent {
  readonly id: string;
  readonly status: DshAgentStatus;
  readonly session: DshSession;
  /** Queue an ordinary follow-up turn and wake the driver. */
  followup(message: DshUserMessage): void;
}

/** A registered tool definition (`ctx.tools.register`). */
export interface DshToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: Record<string, unknown>;
    render(args: unknown, value: unknown): readonly DshContentBlock[];
  };
  execute(args: unknown, exec: { readonly signal: AbortSignal }): Promise<unknown>;
}

/** The dsh context surface the EYE registers against (Cordis ctx subset). */
export interface DshContext {
  readonly sessions: {
    list(): readonly DshSession[];
    get(id: string): DshSession | undefined;
  };
  /** Optional service lookup (Cordis ctx.get). Returns undefined while the
   *  named service is not mounted; the EYE uses it for the durable session
   *  corpus (sessionQuery / sessionPersistence) without hard-injecting it. */
  get?(name: string): unknown;
  readonly agents: {
    list(): readonly DshAgent[];
    get(id: string): DshAgent | undefined;
    /** The initiating Agent of the current asynchronous driver chain. */
    currentInitiator(): DshAgent | undefined;
  };
  readonly tools: {
    register(definition: DshToolDefinition): () => void;
  };
  /** Subscribe to one typed event; returns the disposer. */
  on(event: string, listener: (...args: never[]) => void): () => void;
  /** Register an effect; the callback returns its disposer. */
  effect(effect: () => (() => void) | void): void;
}
