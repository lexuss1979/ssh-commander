import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { getSettings, updateSettings, type McpTokenEntry, type McpTokenScope } from '../services/settings.js';
import { getProfile } from '../profiles.js';

/**
 * MCP token management (docs/mcp-plan.md): the tokens live in
 * data/settings.json (`mcpTokens`), only as sha256 hashes — the raw
 * `sc_mcp_…` secret is shown to the user exactly once at creation and is
 * never stored or logged.
 *
 * A token is a capability, not a credential pair: it carries the scope
 * (readonly/operate/full) and is bound to one server profile. Revocation is
 * immediate — every request re-reads the store.
 */

const TOKEN_PREFIX = 'sc_mcp_';

/** What the Settings UI sees: everything except the hash (it is of no use,
 * but the less leaves the process, the better). */
export type SafeMcpToken = Omit<McpTokenEntry, 'tokenHash'>;

export class McpTokenError extends Error {}

export function listMcpTokens(): SafeMcpToken[] {
  return (getSettings()?.mcpTokens ?? []).map(({ tokenHash: _hash, ...rest }) => rest);
}

function hashToken(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

/**
 * Creates a token. The profile must exist (a token for a deleted server is
 * useless); the `full` scope (no approval pauses at all) additionally
 * requires an explicit risk acknowledgement in the same request — the same
 * server-side gate as the agent's `never` mode.
 */
export function createMcpToken(input: {
  name: string;
  scope: McpTokenScope;
  profileId: string;
  riskAcknowledged?: boolean;
}): { token: SafeMcpToken; secret: string } {
  const name = input.name.trim();
  if (!name) throw new McpTokenError('Token name is required');
  if (name.length > 64) throw new McpTokenError('Token name is too long (max 64)');
  if (!['readonly', 'operate', 'full'].includes(input.scope)) {
    throw new McpTokenError('Scope must be readonly, operate or full');
  }
  if (input.scope === 'full' && input.riskAcknowledged !== true) {
    throw new McpTokenError('The full scope requires an explicit risk acknowledgement');
  }
  if (!getProfile(input.profileId)) throw new McpTokenError('Profile not found');

  const secret = TOKEN_PREFIX + crypto.randomBytes(24).toString('base64url');
  const entry: McpTokenEntry = {
    id: randomUUID(),
    name,
    tokenHash: hashToken(secret),
    scope: input.scope,
    profileId: input.profileId,
    createdAt: Date.now(),
  };
  updateSettings({ mcpTokens: [...(getSettings()?.mcpTokens ?? []), entry] });
  const { tokenHash: _hash, ...safe } = entry;
  return { token: safe, secret };
}

export function revokeMcpToken(id: string): boolean {
  const current = getSettings()?.mcpTokens ?? [];
  if (!current.some((t) => t.id === id)) return false;
  updateSettings({ mcpTokens: current.filter((t) => t.id !== id) });
  return true;
}

/** Verifies an `Authorization: Bearer` secret against the stored hashes. */
export function verifyMcpToken(secret: string): McpTokenEntry | null {
  if (!secret.startsWith(TOKEN_PREFIX)) return null;
  const hash = hashToken(secret);
  const entry = (getSettings()?.mcpTokens ?? []).find((t) => t.tokenHash === hash);
  return entry ? { ...entry } : null;
}

// lastUsedAt is informational (the Settings list), not an audit log — writing
// settings.json on every call would be waste. Persist at most once a minute.
const MIN_TOUCH_INTERVAL_MS = 60_000;

export function touchMcpToken(id: string): void {
  const current = getSettings()?.mcpTokens ?? [];
  const entry = current.find((t) => t.id === id);
  if (!entry) return;
  const now = Date.now();
  if (entry.lastUsedAt && now - entry.lastUsedAt < MIN_TOUCH_INTERVAL_MS) return;
  try {
    updateSettings({
      mcpTokens: current.map((t) => (t.id === id ? { ...t, lastUsedAt: now } : t)),
    });
  } catch (err) {
    // A throttled "last used" stamp must never fail a tool call.
    console.warn(`mcp: failed to persist lastUsedAt for token ${id}:`, err);
  }
}
