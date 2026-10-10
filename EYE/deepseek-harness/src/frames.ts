// Shared frame-send/request surface for the dsh EYE package. The manager
// stamps time/host/agentType; hosts only build the session/event part.
// Kept separate from any host-specific tool shape so events.ts and the boss
// tool core share one type (the OpenClaw package defines the same alias in
// its tools/boss.ts).

import type { UnifiedEnvelopeInput } from "./protocol.js";

/** Best-effort unified-envelope send (false when the socket is not open). */
export type SendFrame = <D>(env: UnifiedEnvelopeInput<D>) => boolean;
