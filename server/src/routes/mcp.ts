import { Router } from 'express';
import { z } from 'zod';
import { createMcpToken, listMcpTokens, revokeMcpToken, McpTokenError } from '../mcp/tokens.js';
import { decideMcpApproval, pendingApprovals } from '../mcp/pending.js';
import { recentMcpCalls } from '../mcp/audit.js';
import { activityByToken } from '../mcp/status.js';

/**
 * MCP management API for the Settings UI (docs/mcp-plan.md): token CRUD,
 * pending approvals, live client activity and the call journal. Everything
 * sits behind requireAuth (mounted in index.ts) — the MCP endpoint itself
 * is the only bearer-token-authenticated surface of the app.
 */
export const mcpApiRouter = Router();

mcpApiRouter.get('/tokens', (_req, res) => {
  // The token list is enriched with the live pulse (mcp/status.ts): a
  // stateless HTTP client has no "session", so the freshest last-seen and
  // the running-calls counter come from memory, not the persisted
  // lastUsedAt (which is throttled to once a minute).
  const activity = activityByToken();
  const tokens = listMcpTokens().map((token) => {
    const live = activity.get(token.id);
    return live ? { ...token, lastSeenAt: live.lastSeenAt, inFlight: live.inFlight } : token;
  });
  res.json({ tokens });
});

const createBodySchema = z.object({
  name: z.string({ invalid_type_error: 'Имя токена должно быть строкой' }).trim()
    .min(1, 'Имя токена обязательно')
    .max(64, 'Имя токена — не длиннее 64 символов'),
  scope: z.enum(['readonly', 'operate', 'full'], {
    errorMap: () => ({ message: 'Скоуп должен быть readonly, operate или full' }),
  }),
  profileId: z.string({ invalid_type_error: 'profileId должен быть строкой' }).min(1, 'Выберите сервер'),
  riskAcknowledged: z.boolean().optional(),
});

mcpApiRouter.post('/tokens', (req, res) => {
  const parsed = createBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Некорректные данные' });
    return;
  }
  try {
    // The secret is returned exactly once and never stored in plain text.
    const created = createMcpToken(parsed.data);
    res.status(201).json({ token: created.token, secret: created.secret });
  } catch (err) {
    if (err instanceof McpTokenError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
});

mcpApiRouter.delete('/tokens/:id', (req, res) => {
  if (!revokeMcpToken(req.params.id)) {
    res.status(404).json({ error: 'Токен не найден' });
    return;
  }
  res.json({ ok: true });
});

mcpApiRouter.get('/approvals', (_req, res) => {
  res.json({ items: pendingApprovals() });
});

const decisionSchema = z.object({
  decision: z.enum(['approve', 'reject'], {
    errorMap: () => ({ message: 'Решение должно быть approve или reject' }),
  }),
});

mcpApiRouter.post('/approvals/:id', (req, res) => {
  const parsed = decisionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Некорректные данные' });
    return;
  }
  if (!decideMcpApproval(req.params.id, parsed.data.decision)) {
    res.status(404).json({ error: 'Подтверждение не найдено или уже обработано' });
    return;
  }
  res.json({ ok: true });
});

mcpApiRouter.get('/audit', (req, res) => {
  const limit = Number(req.query.limit);
  // The journal loads on demand; `tokenId` narrows it to one client.
  const filter = typeof req.query.tokenId === 'string' && req.query.tokenId ? req.query.tokenId : null;
  const items = filter
    ? recentMcpCalls(Number.isFinite(limit) ? limit : 100).filter((r) => r.tokenId === filter)
    : recentMcpCalls(Number.isFinite(limit) ? limit : 100);
  res.json({ items });
});
