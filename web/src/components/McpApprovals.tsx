import { useEffect, useRef, useState } from 'react';
import { decideMcpApproval, type McpPendingItem } from '../api';
import { useT } from '../i18n';
import type { I18nKey } from '../i18n';

const TOOL_LABELS: Record<string, I18nKey> = {
  exec: 'agent.tool.exec',
  exec_readonly: 'agent.tool.execReadonly',
  read_file: 'agent.tool.readFile',
  read_memory: 'agent.tool.readMemory',
  list_dir: 'agent.tool.listDir',
  write_file: 'agent.tool.writeFile',
  docker_ps: 'agent.tool.dockerPs',
  docker_logs: 'agent.tool.dockerLogs',
  docker_inspect: 'agent.tool.dockerInspect',
  docker_action: 'agent.tool.dockerAction',
  security_audit: 'agent.tool.securityAudit',
  // disk_usage has no UI label of its own — the raw name is shown.
};

function toolLabel(t: (key: I18nKey) => string, tool: string): string {
  const key = TOOL_LABELS[tool];
  return key ? t(key) : tool;
}

/** Short argument summary for the pending card (path/action/command first). */
function argsSummary(args: Record<string, unknown>): string {
  const pick = ['command', 'path', 'action', 'target', 'containerId', 'image'];
  const parts: string[] = [];
  for (const key of pick) {
    const v = args[key];
    if (v !== undefined && v !== '') parts.push(`${key}: ${String(v)}`);
  }
  return parts.join(' · ') || JSON.stringify(args);
}

/**
 * Pending MCP approvals (docs/mcp-plan.md): an `operate`-scope mutation
 * called by an external coding agent parks on the server until a human
 * decides. This component is the human side — a floating panel fed by the
 * `/ws/mcp` socket (session-cookie auth): the server pushes the full
 * `mcp_pending` snapshot on connect and on every change, so a decision made
 * in another tab disappears here too. The socket reconnects on close while
 * the app stays authenticated.
 */
export function McpApprovals({ showError }: { showError: (msg: string) => void }) {
  const { t } = useT();
  const [items, setItems] = useState<McpPendingItem[]>([]);
  const [deciding, setDeciding] = useState<string | null>(null);
  // Re-render every second for the countdown to expiresAt.
  const [, tick] = useState(0);
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    const interval = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(interval);
  }, []);

  useEffect(() => {
    let closed = false;
    let retry: number | null = null;
    const connect = (): void => {
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${window.location.host}/ws/mcp`);
      socketRef.current = ws;
      ws.onmessage = (event) => {
        try {
          const frame = JSON.parse(String(event.data)) as { type?: string; items?: McpPendingItem[] };
          if (frame.type === 'mcp_pending' && Array.isArray(frame.items)) {
            setItems(frame.items);
          }
        } catch {
          /* ignore malformed frames */
        }
      };
      ws.onclose = () => {
        if (closed) return;
        retry = window.setTimeout(connect, 2000);
      };
    };
    connect();
    return () => {
      closed = true;
      if (retry !== null) window.clearTimeout(retry);
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, []);

  const decide = async (id: string, decision: 'approve' | 'reject') => {
    setDeciding(id);
    try {
      await decideMcpApproval(id, decision);
      // The server broadcasts the updated snapshot over the socket; the
      // optimistic local removal avoids a flicker on slow frames.
      setItems((cur) => cur.filter((item) => item.id !== id));
    } catch (err) {
      showError((err as Error).message);
    } finally {
      setDeciding(null);
    }
  };

  if (items.length === 0) return null;

  const now = Date.now();
  return (
    <div className="mcp-pending-stack" role="region" aria-label={t('mcp.pending.title')}>
      {items.map((item) => {
        const secondsLeft = Math.max(0, Math.round((item.expiresAt - now) / 1000));
        return (
          <div key={item.id} className="mcp-pending-card">
            <div className="mcp-pending-head">
              <strong>{t('mcp.pending.title')}</strong>
              <span className="muted">{t('mcp.pending.expires', { s: secondsLeft })}</span>
            </div>
            <p className="mcp-pending-sub">
              {t('mcp.pending.subtitle', { token: item.tokenName, profile: item.profileName })}
            </p>
            <div className="mcp-pending-tool">
              <strong>{toolLabel(t, item.tool)}</strong>
              <code>{argsSummary(item.args)}</code>
            </div>
            <div className="mcp-pending-actions">
              <button
                className="btn btn-primary"
                disabled={deciding === item.id}
                onClick={() => void decide(item.id, 'approve')}
              >
                {t('agent.approve')}
              </button>
              <button
                className="btn btn-danger"
                disabled={deciding === item.id}
                onClick={() => void decide(item.id, 'reject')}
              >
                {t('agent.reject')}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
