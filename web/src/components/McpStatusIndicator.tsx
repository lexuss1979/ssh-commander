import { useEffect, useState } from 'react';
import { isClientActive, useMcpFeed } from '../hooks/useMcpFeed';
import { useT } from '../i18n';

// Plug icon in the project's SVG stroke style.
const PLUG_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M9 2v6M15 2v6" />
    <path d="M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6V8z" />
    <path d="M12 17v5" />
  </svg>
);

/**
 * The MCP activity indicator in the sidebar header (docs/mcp-plan.md):
 * shows up only while some coding-agent token is live — active within the
 * last minute or running a tool call. A badge counts the active clients,
 * the tooltip names them; the click opens Settings on the MCP section.
 * The feed is the shared /ws/mcp socket (useMcpFeed); "active" fades out
 * on the client clock, no server push needed for silence.
 */
export function McpStatusIndicator({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { t } = useT();
  const { clients } = useMcpFeed();
  // Ticks once a second so "went quiet" fades the indicator out on time.
  const [, tick] = useState(0);
  useEffect(() => {
    const interval = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(interval);
  }, []);

  const now = Date.now();
  const active = clients.filter((c) => isClientActive(c, now));
  if (active.length === 0) return null;

  const running = active.reduce((sum, c) => sum + c.inFlight, 0);
  const title = [
    t('mcp.indicatorTitle'),
    ...active.map((c) =>
      `${c.tokenName}${c.inFlight > 0 ? ` — ${t('mcp.indicatorRunning', { n: c.inFlight })}` : ` — ${t('mcp.indicatorActive')}`}`,
    ),
  ].join('\n');

  return (
    <button
      type="button"
      className={`mcp-status-indicator${running > 0 ? ' busy' : ''}`}
      title={title}
      aria-label={t('mcp.indicatorTitle')}
      onClick={onOpenSettings}
    >
      {PLUG_ICON}
      <span className="mcp-indicator-badge">{active.length}</span>
    </button>
  );
}
