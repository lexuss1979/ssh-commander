import type { WebSocket } from 'ws';

/**
 * Operator sockets — web UI clients of `WS /ws/mcp` (session-cookie auth,
 * the upgrade lives in index.ts). Two feeds share one connection: pending
 * approvals (mcp/pending.ts) and the live client-activity status
 * (mcp/status.ts). Kept here so the two modules do not import each other.
 */

const operators = new Set<WebSocket>();

/**
 * A web UI socket joins. `initial` frames (the pending-approvals and status
 * snapshots) are sent immediately so a fresh tab renders the current state
 * without waiting for the next change.
 */
export function attachMcpOperator(ws: WebSocket, initial: unknown[] = []): void {
  operators.add(ws);
  ws.on('close', () => operators.delete(ws));
  for (const frame of initial) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  }
}

/** Whether anything is listening right now (an approval can be decided). */
export function hasOpenOperator(): boolean {
  return [...operators].some((ws) => ws.readyState === ws.OPEN);
}

/** Push a frame to every connected operator. */
export function broadcastToOperators(frame: unknown): void {
  const data = JSON.stringify(frame);
  for (const ws of operators) {
    if (ws.readyState === ws.OPEN) ws.send(data);
  }
}
