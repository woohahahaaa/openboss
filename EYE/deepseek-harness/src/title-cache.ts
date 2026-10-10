// Session-title cache for event envelopes (sessionName) and the
// get.session_info list view. Titles are durable `session/title` events on
// the session log; the translator keeps the cache current for every title
// committed while the plugin is mounted, and a session first seen without a
// live title is folded once from its event snapshot (a resumed session may
// already carry titles from before the plugin existed).

import type { DshSession, DshSessionEvent } from "./dsh-types.js";

export class TitleCache {
  /** sessionID → known title ("" marks a resolved no-title). */
  private readonly titles = new Map<string, string>();

  /** Record a committed `session/title` event. */
  note(sessionID: string, event: DshSessionEvent): void {
    const title = (event.data as { title?: unknown }).title;
    if (typeof title === "string" && title.length > 0) this.titles.set(sessionID, title);
  }

  /** The session title when known, folding the log once per session. */
  get(session: DshSession): string | undefined {
    const cached = this.titles.get(session.id);
    if (cached !== undefined) return cached.length > 0 ? cached : undefined;
    let title = "";
    try {
      for (const event of session.snapshotEvents()) {
        if (event.type === "session/title") {
          const value = (event.data as { title?: unknown }).title;
          if (typeof value === "string" && value.length > 0) title = value;
        }
      }
    } catch {
      title = "";
    }
    this.titles.set(session.id, title);
    return title.length > 0 ? title : undefined;
  }
}
