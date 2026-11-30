import { useSyncExternalStore } from 'react';
import type { McpPendingItem } from '../api';

/**
 * The shared `/ws/mcp` feed (docs/mcp-plan.md): pending approvals and the
 * live client-activity status, one socket for every consumer (the floating
 * approvals panel, the sidebar indicator, the Settings → MCP section).
 *
 * A module-level store + useSyncExternalStore: the socket opens when the
 * first subscriber mounts (right after login) and closes when the last one
 * unmounts (logout). The server pushes full snapshots on connect and on
 * every change — no client-side merging, a frame simply replaces the list.
 */

/** Per-token live pulse, the `mcp_status` frame payload. */
export interface McpActivityEntry {
  tokenId: string;
  tokenName: string;
  scope: 'readonly' | 'operate' | 'full';
  profileId: string;
  lastSeenAt: number;
  inFlight: number;
}

export interface McpFeedState {
  pending: McpPendingItem[];
  clients: McpActivityEntry[];
  connected: boolean;
}

const state: McpFeedState = { pending: [], clients: [], connected: false };
const listeners = new Set<() => void>();

function emit(patch: Partial<McpFeedState>): void {
  // New object identity: useSyncExternalStore compares by reference.
  Object.assign(state, patch);
  for (const listener of listeners) listener();
}

let socket: WebSocket | null = null;
let subscribers = 0;
let retryTimer: number | null = null;

function connect(): void {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${window.location.host}/ws/mcp`);
  socket = ws;
  ws.onopen = () => emit({ connected: true });
  ws.onmessage = (event) => {
    try {
      const frame = JSON.parse(String(event.data)) as {
        type?: string;
        items?: McpPendingItem[];
        clients?: McpActivityEntry[];
      };
      if (frame.type === 'mcp_pending' && Array.isArray(frame.items)) {
        emit({ pending: frame.items });
      } else if (frame.type === 'mcp_status' && Array.isArray(frame.clients)) {
        emit({ clients: frame.clients });
      }
    } catch {
      /* ignore malformed frames */
    }
  };
  ws.onclose = () => {
    emit({ connected: false });
    socket = null;
    if (subscribers > 0 && retryTimer === null) {
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, 2000);
    }
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (subscribers === 0) connect();
  subscribers += 1;
  return () => {
    listeners.delete(listener);
    subscribers -= 1;
    if (subscribers === 0) {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      socket?.close();
      socket = null;
      // Drop the stale lists: after a logout the next login must not flash
      // old approvals — the fresh connect brings the real snapshots.
      emit({ pending: [], clients: [], connected: false });
    }
  };
}

function getSnapshot(): McpFeedState {
  return state;
}

export function useMcpFeed(): McpFeedState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Optimistic local removal after a decision: the server broadcasts the
 * updated snapshot within a frame, this only kills the flicker in between.
 */
export function dismissPending(id: string): void {
  if (!state.pending.some((item) => item.id === id)) return;
  emit({ pending: state.pending.filter((item) => item.id !== id) });
}

/** "Active now": seen within the last minute or running a tool call. */
export function isClientActive(client: McpActivityEntry, now = Date.now()): boolean {
  return client.inFlight > 0 || now - client.lastSeenAt < 60_000;
}
