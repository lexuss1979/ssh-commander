import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';

/**
 * Approval hub for MCP tool calls (docs/mcp-plan.md).
 *
 * MCP has no standardized confirmation flow, and a client-side "always
 * allow" is not a boundary we control — so an `operate`-scope mutation
 * pauses here until a human clicks approve/reject in the ssh-commander web
 * UI (the same invariant as the web agent: irreversible actions are
 * confirmed by the user, never by the calling model).
 *
 * The web UI subscribes over WS `/ws/mcp` (session-cookie auth, same gate
 * as the other sockets) and receives the full pending snapshot on connect
 * and on every change — the `message_queue` frame pattern. With no
 * operator connected a pending call is pointless: it is refused immediately
 * (fail-closed) instead of silently expiring two minutes later.
 */

export const MCP_APPROVAL_TIMEOUT_MS = 120_000;

export interface McpPendingApproval {
  id: string;
  tokenId: string;
  tokenName: string;
  scope: 'readonly' | 'operate' | 'full';
  tool: string;
  args: Record<string, unknown>;
  profileId: string;
  profileName: string;
  createdAt: number;
  expiresAt: number;
}

type Decision = 'approved' | 'rejected' | 'timeout';

interface PendingEntry {
  view: McpPendingApproval;
  resolve: (decision: Decision) => void;
  timer: NodeJS.Timeout;
}

const operators = new Set<WebSocket>();
const pending = new Map<string, PendingEntry>();

function broadcast(): void {
  const items = [...pending.values()].map((p) => p.view);
  const frame = JSON.stringify({ type: 'mcp_pending', items });
  for (const ws of operators) {
    if (ws.readyState === ws.OPEN) ws.send(frame);
  }
}

/** A web UI socket joins (the /ws/mcp upgrade in index.ts). */
export function attachMcpOperator(ws: WebSocket): void {
  operators.add(ws);
  ws.on('close', () => operators.delete(ws));
  // The fresh snapshot lets a reconnected tab render the list at once.
  ws.send(JSON.stringify({ type: 'mcp_pending', items: [...pending.values()].map((p) => p.view) }));
}

/** Whether an approval can be seen and decided at all right now. */
export function hasMcpOperator(): boolean {
  return [...operators].some((ws) => ws.readyState === ws.OPEN);
}

export function pendingApprovals(): McpPendingApproval[] {
  return [...pending.values()].map((p) => p.view);
}

/**
 * Parks a mutating call until a decision arrives from the web UI or the
 * timeout expires. The timeout resolves (not rejects): the caller turns it
 * into a regular tool-result error for the MCP client.
 */
export function requestMcpApproval(input: Omit<McpPendingApproval, 'id' | 'createdAt' | 'expiresAt'>): Promise<Decision> {
  const view: McpPendingApproval = {
    ...input,
    id: randomUUID(),
    createdAt: Date.now(),
    expiresAt: Date.now() + MCP_APPROVAL_TIMEOUT_MS,
  };
  return new Promise<Decision>((resolve) => {
    const entry: PendingEntry = {
      view,
      resolve,
      timer: setTimeout(() => {
        pending.delete(view.id);
        resolve('timeout');
        broadcast();
      }, MCP_APPROVAL_TIMEOUT_MS),
    };
    pending.set(view.id, entry);
    broadcast();
  });
}

/** Approve/reject from the web UI (POST /api/mcp/approvals/:id). */
export function decideMcpApproval(id: string, decision: 'approve' | 'reject'): boolean {
  const entry = pending.get(id);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pending.delete(id);
  entry.resolve(decision === 'approve' ? 'approved' : 'rejected');
  broadcast();
  return true;
}

/** Drops everything pending (tests; also usable on shutdown). */
export function clearPendingApprovals(): void {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.resolve('timeout');
  }
  pending.clear();
  broadcast();
}
