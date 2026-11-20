import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  createMcpToken,
  fetchMcpAudit,
  fetchMcpTokens,
  revokeMcpToken,
  type McpAuditEntry,
  type McpToken,
} from '../api';
import { api } from '../api';
import { formatDate } from '../api';
import type { Profile } from '../types';
import { useT } from '../i18n';
import type { I18nKey } from '../i18n';

// Typed key maps (the AgentPage agent.tool.* pattern): t() takes literal
// keys, so the scope/status badges resolve through explicit records.
const SCOPE_LABELS: Record<McpToken['scope'], I18nKey> = {
  readonly: 'mcp.scopeReadonly',
  operate: 'mcp.scopeOperate',
  full: 'mcp.scopeFull',
};

const STATUS_LABELS: Record<McpAuditEntry['status'], I18nKey> = {
  ok: 'mcp.statusOk',
  error: 'mcp.statusError',
  rejected: 'mcp.statusRejected',
  timeout: 'mcp.statusTimeout',
  forbidden: 'mcp.statusForbidden',
  no_operator: 'mcp.statusNoOperator',
  busy: 'mcp.statusBusy',
};

/**
 * The "MCP" settings section (docs/mcp-plan.md): tokens for external coding
 * agents (Claude Code, Cursor, …) — creation with a scope, the one-time
 * secret with a ready client config snippet, revocation, and the recent
 * calls journal. The section fetches everything fresh on mount, like the AI
 * section.
 */
export function McpSection({ showError, showSuccess }: { showError: (msg: string) => void; showSuccess: (msg: string) => void }) {
  const { t } = useT();
  const [tokens, setTokens] = useState<McpToken[] | null>(null);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [auditItems, setAuditItems] = useState<McpAuditEntry[]>([]);
  const [loadError, setLoadError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  // Create form state.
  const [name, setName] = useState('');
  const [scope, setScope] = useState<McpToken['scope']>('readonly');
  const [profileId, setProfileId] = useState('');
  const [riskAck, setRiskAck] = useState(false);
  const [busy, setBusy] = useState(false);
  // The one-time secret of the just-created token (shown until dismissal).
  const [created, setCreated] = useState<{ name: string; secret: string } | null>(null);
  const [copied, setCopied] = useState('');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [tokenRes, profileList, auditRes] = await Promise.all([
          fetchMcpTokens(),
          api<Profile[]>('/api/profiles'),
          fetchMcpAudit(20),
        ]);
        if (cancelled) return;
        setTokens(tokenRes.tokens);
        setProfiles(profileList);
        setAuditItems(auditRes.items);
        setLoadError('');
      } catch (err) {
        if (cancelled) return;
        setLoadError((err as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const profileName = useCallback((id: string) => profiles.find((p) => p.id === id)?.name ?? id, [profiles]);

  const endpoint = `${window.location.origin}/mcp`;
  const configSnippet = useMemo(() => JSON.stringify(
    {
      mcpServers: {
        'ssh-commander': {
          type: 'http',
          url: endpoint,
          headers: { Authorization: `Bearer ${created?.secret ?? '<TOKEN>'}` },
        },
      },
    },
    null,
    2,
  ), [endpoint, created]);

  const copy = useCallback(async (what: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      window.setTimeout(() => setCopied((cur) => (cur === what ? '' : cur)), 2000);
    } catch {
      showError(t('common.errorRequest'));
    }
  }, [showError, t]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      showError(t('mcp.errorNameRequired'));
      return;
    }
    if (!profileId) {
      showError(t('mcp.errorProfileRequired'));
      return;
    }
    if (scope === 'full' && !riskAck) {
      showError(t('mcp.errorRiskRequired'));
      return;
    }
    setBusy(true);
    try {
      const res = await createMcpToken({
        name: name.trim(),
        scope,
        profileId,
        ...(scope === 'full' ? { riskAcknowledged: true } : {}),
      });
      setCreated({ name: res.token.name, secret: res.secret });
      setName('');
      setRiskAck(false);
      setReloadKey((k) => k + 1);
    } catch (err) {
      showError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (token: McpToken) => {
    if (!window.confirm(t('mcp.revokeConfirm', { name: token.name }))) return;
    try {
      await revokeMcpToken(token.id);
      setReloadKey((k) => k + 1);
      showSuccess(t('mcp.revoked'));
    } catch (err) {
      showError((err as Error).message);
    }
  };

  if (loadError) {
    return (
      <div className="empty-state">
        <p>{t('settings.loadFailed', { error: loadError })}</p>
        <button className="btn btn-primary" onClick={() => setReloadKey((k) => k + 1)}>
          {t('common.retry')}
        </button>
      </div>
    );
  }
  if (!tokens) {
    return <p className="muted settings-loading">{t('common.loading')}</p>;
  }

  return (
    <section className="settings-section mcp-section">
      <h2>{t('settings.sectionMcp')}</h2>
      <p className="muted settings-hint">{t('mcp.intro')}</p>
      <div className="mcp-endpoint">
        <span className="field-label">{t('mcp.endpointLabel')}</span>
        <code>{endpoint}</code>
      </div>

      {created && (
        <div className="mcp-secret-box">
          <strong>{t('mcp.secretTitle')}</strong>
          <p className="muted">{t('mcp.secretHint')}</p>
          <div className="mcp-secret-row">
            <code>{created.secret}</code>
            <button type="button" className="btn" onClick={() => void copy('secret', created.secret)}>
              {copied === 'secret' ? t('mcp.copied') : t('mcp.copySecret')}
            </button>
          </div>
          <p className="muted">{t('mcp.configHint')}</p>
          <pre className="mcp-config-snippet">{configSnippet}</pre>
          <div className="settings-actions">
            <button type="button" className="btn" onClick={() => void copy('config', configSnippet)}>
              {copied === 'config' ? t('mcp.copied') : t('mcp.copyConfig')}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setCreated(null)}>
              {t('common.close')}
            </button>
          </div>
        </div>
      )}

      <form onSubmit={submit} className="mcp-create-form">
        <label className="field-label" htmlFor="mcp-token-name">{t('mcp.nameLabel')}</label>
        <input
          id="mcp-token-name"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t('mcp.namePlaceholder')}
          autoComplete="off"
        />
        <label className="field-label" htmlFor="mcp-token-profile">{t('mcp.profileLabel')}</label>
        <select
          id="mcp-token-profile"
          value={profileId}
          onChange={(e) => setProfileId(e.target.value)}
        >
          <option value="">{t('mcp.profilePick')}</option>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
        <label className="field-label" htmlFor="mcp-token-scope">{t('mcp.scopeLabel')}</label>
        <select
          id="mcp-token-scope"
          value={scope}
          onChange={(e) => {
            setScope(e.target.value as McpToken['scope']);
            setRiskAck(false);
          }}
        >
          <option value="readonly">{t('mcp.scopeReadonly')}</option>
          <option value="operate">{t('mcp.scopeOperate')}</option>
          <option value="full">{t('mcp.scopeFull')}</option>
        </select>
        <p className="muted settings-hint">
          {scope === 'readonly' ? t('mcp.scopeReadonlyDesc')
            : scope === 'operate' ? t('mcp.scopeOperateDesc')
            : t('mcp.scopeFullDesc')}
        </p>
        {scope === 'full' && (
          <label className="mcp-risk-ack">
            <input
              type="checkbox"
              checked={riskAck}
              onChange={(e) => setRiskAck(e.target.checked)}
            />
            {t('mcp.riskAck')}
          </label>
        )}
        <div className="settings-actions">
          <button className="btn btn-primary" disabled={busy || profiles.length === 0}>
            {busy ? t('settings.saving') : t('mcp.createButton')}
          </button>
        </div>
      </form>

      <h3>{t('mcp.tokensTitle')}</h3>
      {tokens.length === 0 && <p className="muted">{t('mcp.noTokens')}</p>}
      {tokens.length > 0 && (
        <ul className="mcp-token-list">
          {tokens.map((token) => (
            <li key={token.id} className="mcp-token-row">
              <span className="mcp-token-main">
                <strong>{token.name}</strong>
                <span className={`mcp-scope-badge ${token.scope}`}>{t(SCOPE_LABELS[token.scope])}</span>
              </span>
              <span className="muted mcp-token-meta">
                {t('mcp.serverLabel')}: {profileName(token.profileId)} · {t('mcp.createdLabel')} {formatDate(token.createdAt)}
                {' · '}
                {token.lastUsedAt
                  ? `${t('mcp.lastUsed')} ${formatDate(token.lastUsedAt)}`
                  : t('mcp.neverUsed')}
              </span>
              <button type="button" className="btn btn-danger btn-mini" onClick={() => void revoke(token)}>
                {t('mcp.revoke')}
              </button>
            </li>
          ))}
        </ul>
      )}

      <h3>{t('mcp.auditTitle')}</h3>
      {auditItems.length === 0 && <p className="muted">{t('mcp.auditEmpty')}</p>}
      {auditItems.length > 0 && (
        <ul className="mcp-audit-list">
          {auditItems.map((item) => (
            <li key={item.id} className="mcp-audit-row">
              <span className={`mcp-status-badge ${item.status}`}>
                {t(STATUS_LABELS[item.status])}
                {item.approved ? ` · ${t('mcp.auditApproved')}` : ''}
              </span>
              <code>{item.tool}</code>
              <span className="muted">
                {item.tokenName} · {profileName(item.profileId)} · {formatDate(item.ts)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
