import type { McpTokenEntry } from '../services/settings.js';
import { getSettings } from '../services/settings.js';
import { broadcastToOperators } from './operators.js';

/**
 * Live MCP client activity (docs/mcp-plan.md): the MCP endpoint is
 * stateless, so "connected" means "recently seen". Every authenticated
 * request stamps `lastSeenAt` for its token; every tools/call occupies an
 * in-flight slot while it runs. The snapshot goes to the web UI over the
 * operator socket as `mcp_status` frames (throttled — a chatty agent may
 * fire many requests per second) and enriches `GET /api/mcp/tokens`.
 *
 * The registry is in-memory and per-process: it is a live pulse, not
 * history — history is `data/mcp-audit.json`. "Active now" is derived on
 * the client from `lastSeenAt` (within 60 s) or `inFlight > 0`, so a client
 * going idle needs no server push to fade out.
 */

/** What the UI sees per token. */
export interface McpClientActivity {
  tokenId: string;
  tokenName: string;
  scope: McpTokenEntry['scope'];
  profileId: string;
  /** Last authenticated request, epoch ms. */
  lastSeenAt: number;
  /** Running tools/call executions right now. */
  inFlight: number;
}

const activity = new Map<string, McpClientActivity>();

// Throttle: coalesce a burst of requests into one frame; the trailing edge
// always fires, so the final state lands.
const BROADCAST_THROTTLE_MS = 500;
let broadcastTimer: NodeJS.Timeout | null = null;

function scheduleBroadcast(): void {
  if (broadcastTimer !== null) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    broadcastToOperators({ type: 'mcp_status', clients: activitySnapshot() });
  }, BROADCAST_THROTTLE_MS);
}

/** Drops entries of revoked/deleted tokens — the snapshot stays honest. */
function activitySnapshot(): McpClientActivity[] {
  const live = new Set((getSettings()?.mcpTokens ?? []).map((t) => t.id));
  const result: McpClientActivity[] = [];
  for (const entry of activity.values()) {
    if (live.has(entry.tokenId)) result.push({ ...entry });
  }
  return result;
}

/** Stamp a request: called after bearer verification of every POST /mcp. */
export function noteMcpRequest(entry: McpTokenEntry): void {
  const current = activity.get(entry.id);
  if (current) {
    current.lastSeenAt = Date.now();
  } else {
    activity.set(entry.id, {
      tokenId: entry.id,
      tokenName: entry.name,
      scope: entry.scope,
      profileId: entry.profileId,
      lastSeenAt: Date.now(),
      inFlight: 0,
    });
  }
  scheduleBroadcast();
}

/** Occupy an in-flight slot for the duration of one tools/call. */
export function acquireToolSlot(entry: McpTokenEntry): void {
  const current = activity.get(entry.id);
  if (current) current.inFlight += 1;
  else
    activity.set(entry.id, {
      tokenId: entry.id,
      tokenName: entry.name,
      scope: entry.scope,
      profileId: entry.profileId,
      lastSeenAt: Date.now(),
      inFlight: 1,
    });
  scheduleBroadcast();
}

export function releaseToolSlot(entry: McpTokenEntry): void {
  const current = activity.get(entry.id);
  if (current && current.inFlight > 0) current.inFlight -= 1;
  scheduleBroadcast();
}

/** Current in-flight count for the busy gate (mcp/server.ts). */
export function inFlightCount(tokenId: string): number {
  return activity.get(tokenId)?.inFlight ?? 0;
}

/** The `mcp_status` frame payload for the operator socket. */
export function statusFrame(): { type: 'mcp_status'; clients: McpClientActivity[] } {
  return { type: 'mcp_status', clients: activitySnapshot() };
}

/** Live per-token enrichment for GET /api/mcp/tokens. */
export function activityByToken(): Map<string, McpClientActivity> {
  return new Map(activitySnapshot().map((a) => [a.tokenId, a]));
}
