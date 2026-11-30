import { Router, type Request, type Response } from 'express';
import type { McpTokenEntry } from '../services/settings.js';
import { getProfile } from '../profiles.js';
import type { Profile } from '../types.js';
import { runServerTool, type ToolRunResult } from '../ai/tool-run.js';
import { classifyMcpCall, mcpToolDefs, toolsForScope } from './policy.js';
import { verifyMcpToken, touchMcpToken } from './tokens.js';
import { recordMcpCall, type McpAuditStatus } from './audit.js';
import { hasMcpOperator, requestMcpApproval } from './pending.js';
import { acquireToolSlot, inFlightCount, noteMcpRequest, releaseToolSlot } from './status.js';

/**
 * The MCP server (docs/mcp-plan.md): a stateless streamable-HTTP endpoint on
 * the existing Express app — POST /mcp speaks JSON-RPC 2.0 (initialize, ping,
 * tools/list, tools/call), responses are plain `application/json`. The
 * browser CSRF model does not apply here: the boundary is the Bearer token
 * (a browser page cannot set the Authorization header without a CORS
 * preflight, which nobody answers).
 *
 * Sessions are stateless by design: token → scope → bound profile → tool
 * call. A client reconnect at any moment loses nothing.
 */

const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'ssh-commander', version: '1.0.0' };

// A coding agent may parallelize calls; the bound server is one SSH
// connection pool — keep the queue honest instead of piling up timeouts.
const MAX_CONCURRENT_CALLS = 2;

interface JsonRpcError {
  code: number;
  message: string;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

const ERR_PARSE = -32700;
const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;

function isJsonRpcId(v: unknown): v is string | number | null {
  return v === null || typeof v === 'string' || typeof v === 'number';
}

function toolTextResult(text: string, isError: boolean): Record<string, unknown> {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

/** Tool-result wrapper for statuses that never reached the server. */
function rejectedResult(status: McpAuditStatus, text: string): { result: Record<string, unknown>; status: McpAuditStatus } {
  return { result: toolTextResult(text, true), status };
}

// Per-token in-flight tool executions live in mcp/status.ts — the busy gate
// and the live UI feed read the same counter.

function audit(
  entry: McpTokenEntry,
  tool: string,
  status: McpAuditStatus,
  durationMs: number,
  approved = false,
): void {
  recordMcpCall({
    ts: Date.now(),
    tokenId: entry.id,
    tokenName: entry.name,
    scope: entry.scope,
    profileId: entry.profileId,
    tool,
    status,
    durationMs,
    ...(approved ? { approved: true } : {}),
  });
}

/**
 * Executes one tools/call: scope classification → (approval) → the shared
 * runner (ai/tool-run.ts). Every outcome except a protocol-level bad request
 * is a regular MCP tool result — the calling model can read the reason and
 * adapt, exactly like the web agent's tool_result errors.
 */
async function executeToolCall(
  entry: McpTokenEntry,
  name: unknown,
  rawArgs: unknown,
): Promise<{ result: Record<string, unknown>; status: McpAuditStatus; approved?: boolean } | { protocolError: JsonRpcError }> {
  const started = Date.now();
  if (typeof name !== 'string' || !name) {
    return { protocolError: { code: ERR_INVALID_PARAMS, message: "Missing tool name in params.name" } };
  }
  let args: Record<string, unknown> = {};
  if (rawArgs !== undefined && rawArgs !== null) {
    if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      return { protocolError: { code: ERR_INVALID_PARAMS, message: 'params.arguments must be an object' } };
    }
    args = { ...(rawArgs as Record<string, unknown>) };
  }

  const profile = getProfile(entry.profileId);
  if (!profile) {
    const out = rejectedResult('error', `The server profile bound to this token no longer exists (profile ${entry.profileId}). Revoke the token or rebind it in Settings → MCP.`);
    audit(entry, name, out.status, Date.now() - started);
    return out;
  }

  // The token is bound to one server: an empty/absent `server` argument is
  // the bound one, an explicit value must name the same server. Anything
  // else is refused — an MCP client must not redirect calls to other
  // servers of this app.
  const serverArg = typeof args.server === 'string' ? args.server.trim() : '';
  if (serverArg && serverArg.toLowerCase() !== profile.name.toLowerCase()) {
    const out = rejectedResult('forbidden', `This token is bound to server '${profile.name}' — the '${serverArg}' target is not permitted.`);
    audit(entry, name, out.status, Date.now() - started);
    return out;
  }
  delete args.server;

  const verdict = classifyMcpCall(entry.scope, name, args);
  if (verdict.decision === 'forbidden') {
    const out = rejectedResult('forbidden', verdict.reason);
    audit(entry, name, out.status, Date.now() - started);
    return out;
  }

  if (verdict.decision === 'approve') {
    // Without a connected web UI the approval could never be decided — fail
    // closed right away instead of expiring in the dark.
    if (!hasMcpOperator()) {
      const out = rejectedResult('no_operator', 'This call needs an approval in the ssh-commander web UI, but no operator is connected. Ask the user to open the web UI and retry.');
      audit(entry, name, out.status, Date.now() - started);
      return out;
    }
    const decision = await requestMcpApproval({
      tokenId: entry.id,
      tokenName: entry.name,
      scope: entry.scope,
      tool: name,
      args,
      profileId: profile.id,
      profileName: profile.name,
    });
    if (decision !== 'approved') {
      const text =
        decision === 'timeout'
          ? `Approval timeout: no decision from the ssh-commander web UI within the pending window.`
          : 'Rejected by the user in the ssh-commander web UI.';
      const out = rejectedResult(decision === 'timeout' ? 'timeout' : 'rejected', text);
      audit(entry, name, out.status, Date.now() - started);
      return out;
    }
    // fall through to execution, marked as approved
    return run(entry, profile, name, args, started, true);
  }

  return run(entry, profile, name, args, started, false);
}

async function run(
  entry: McpTokenEntry,
  profile: Profile,
  name: string,
  args: Record<string, unknown>,
  started: number,
  approved: boolean,
): Promise<{ result: Record<string, unknown>; status: McpAuditStatus; approved?: boolean }> {
  if (inFlightCount(entry.id) >= MAX_CONCURRENT_CALLS) {
    const out = rejectedResult('busy', `Too many concurrent tool calls for this token (limit ${MAX_CONCURRENT_CALLS}). Finish or await the previous calls first.`);
    audit(entry, name, out.status, Date.now() - started);
    return out;
  }
  acquireToolSlot(entry);
  let executed: ToolRunResult;
  try {
    executed = await runServerTool({ profile, lang: 'en' }, name, args);
  } finally {
    releaseToolSlot(entry);
  }
  audit(entry, name, executed.status === 'ok' ? 'ok' : 'error', Date.now() - started, approved);
  return {
    result: toolTextResult(executed.output, executed.status === 'error'),
    status: executed.status === 'ok' ? 'ok' : 'error',
    ...(approved ? { approved: true } : {}),
  };
}

/**
 * One JSON-RPC message. Returns a response object, or null for a
 * notification (no response is due). Protocol errors (unknown method, bad
 * params) become JSON-RPC errors; tool outcomes are always results.
 */
export async function handleMcpMessage(entry: McpTokenEntry, message: unknown): Promise<JsonRpcResponse | null> {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return { jsonrpc: '2.0', id: null, error: { code: ERR_INVALID_REQUEST, message: 'Invalid Request — a single JSON-RPC message object is expected' } };
  }
  const msg = message as Record<string, unknown>;
  const id = isJsonRpcId(msg.id) ? msg.id : null;
  const hasId = 'id' in msg && msg.id !== undefined;
  const method = typeof msg.method === 'string' ? msg.method : '';
  const params = (typeof msg.params === 'object' && msg.params !== null && !Array.isArray(msg.params)
    ? msg.params
    : {}) as Record<string, unknown>;

  const reply = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });

  switch (method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const version = PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      const profile = getProfile(entry.profileId);
      const scopeTools = [...toolsForScope(entry.scope)].join(', ');
      return reply({
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          `ssh-commander MCP server: remote server management over SSH. This token is bound to server ` +
          `'${profile?.name ?? entry.profileId}' (${profile?.username ?? '?'}@${profile?.host ?? '?'}) ` +
          `with the '${entry.scope}' scope (available tools: ${scopeTools}). ` +
          `Tool output is secret-redacted and capped; read-only commands pass an allow-list. ` +
          (entry.scope === 'operate'
            ? 'Mutating calls pause for an approval in the ssh-commander web UI — they fail fast if no operator is connected.'
            : ''),
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: mcpToolDefs(entry.scope) });
    case 'tools/call': {
      const executed = await executeToolCall(entry, params.name, params.arguments);
      if ('protocolError' in executed) {
        return { jsonrpc: '2.0', id, error: executed.protocolError };
      }
      return reply(executed.result);
    }
    default:
      if (!method) {
        return hasId
          ? { jsonrpc: '2.0', id, error: { code: ERR_INVALID_REQUEST, message: 'Invalid Request — missing method' } }
          : null;
      }
      if (method.startsWith('notifications/')) return null;
      return { jsonrpc: '2.0', id, error: { code: ERR_METHOD_NOT_FOUND, message: `Method '${method}' is not supported` } };
  }
}

function bearerToken(req: Request): string {
  const header = req.headers.authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

export const mcpHttpRouter = Router();

// The streamable-HTTP server-push channel (SSE on GET) is not used: results
// arrive as plain JSON responses to POST. An explicit 405 tells clients so.
mcpHttpRouter.get('/', (_req, res) => {
  res.status(405).set('Allow', 'POST').json({ error: 'SSE stream is not supported; POST JSON-RPC messages to /mcp' });
});

mcpHttpRouter.post('/', async (req, res) => {
  const token = bearerToken(req);
  const entry = token ? verifyMcpToken(token) : null;
  if (!entry) {
    res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'Unauthorized — a valid MCP token is required (Settings → MCP in the ssh-commander web UI)' });
    return;
  }
  touchMcpToken(entry.id);
  // Live pulse for the web UI (mcp_status frames): "connected" for a
  // stateless HTTP client means "seen just now".
  noteMcpRequest(entry);

  const body = req.body;
  const messages = Array.isArray(body) ? body : [body];
  // The global express.json middleware leaves arrays/objects parsed; a
  // non-object body here means something odd arrived as valid JSON.
  if (messages.some((m) => typeof m !== 'object' || m === null)) {
    res.status(200).json({ jsonrpc: '2.0', id: null, error: { code: ERR_INVALID_REQUEST, message: 'Invalid Request' } });
    return;
  }

  const responses: JsonRpcResponse[] = [];
  for (const message of messages) {
    try {
      const response = await handleMcpMessage(entry, message);
      if (response) responses.push(response);
    } catch (err) {
      console.error('mcp: unexpected handler failure:', err);
      const msg = message as { id?: unknown };
      responses.push({
        jsonrpc: '2.0',
        id: isJsonRpcId(msg.id) ? msg.id : null,
        error: { code: -32603, message: 'Internal error' },
      });
    }
  }
  if (responses.length === 0) {
    // Notifications only — nothing is due.
    res.status(202).end();
    return;
  }
  res.status(200).json(Array.isArray(body) ? responses : responses[0]);
});

// A body that the app-level express.json could not parse never reaches the
// router — it surfaces as an error at the app level. This path-scoped error
// middleware (mounted in index.ts right after the router) answers in the
// protocol's own shape instead of the generic 500.
export function mcpErrorHandler(err: Error, _req: Request, res: Response, next: (e?: unknown) => void): void {
  const parseFailed = (err as { type?: string }).type === 'entity.parse.failed' || err instanceof SyntaxError;
  if (!parseFailed) {
    next(err);
    return;
  }
  res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: ERR_PARSE, message: 'Parse error' } });
}
