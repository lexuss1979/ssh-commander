import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// The MCP server (docs/mcp-plan.md): bearer tokens with scopes over
// settings.json, a stateless JSON-RPC endpoint at POST /mcp, the shared tool
// runner (ai/tool-run.ts), web-UI approvals for `operate` mutations and the
// call journal. The SSH layer is mocked: tool execution here must not touch
// the network (the runner's own behavior is covered by the agent tests).
const dataDir = mkdtempSync(path.join(tmpdir(), 'sc-mcp-'));
process.env.DATA_DIR = dataDir;
delete process.env.AI_SEARCH_API_BASE;

vi.mock('../src/ssh/manager.js', () => ({
  // Deterministic SSH: exec succeeds, SFTP callbacks mirror ssh2 style.
  exec: vi.fn(async () => ({ code: 0, stdout: 'mock-exec-ok', stderr: '' })),
  withSftp: vi.fn(async (_profile: unknown, fn: (s: unknown) => unknown) =>
    fn({
      stat: (_p: string, cb: (e: Error | null, s: unknown) => void) => cb(null, { size: 10 }),
      readFile: (_p: string, _e: string, cb: (e: Error | null, d: string) => void) => cb(null, 'mock-file-content'),
      writeFile: (_p: string, _d: string, _options: unknown, cb: (e: Error | null) => void) => cb(null),
      readdir: (_p: string, cb: (e: Error | null, l: unknown[]) => void) => cb(null, []),
    }),
  ),
}));

type SentFrame = { type: string; items?: Array<Record<string, unknown>> };

/** Fake operator socket for the approvals hub (the terminal-ws.test.ts pattern). */
class FakeWs {
  readonly OPEN = 1;
  readyState = 1;
  sent: SentFrame[] = [];
  private listeners = new Map<string, Array<() => void>>();

  send(data: string): void {
    this.sent.push(JSON.parse(data) as SentFrame);
  }

  close(): void {
    this.readyState = 3;
    for (const fn of [...(this.listeners.get('close') ?? [])]) fn();
  }

  on(event: string, fn: () => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(fn);
    this.listeners.set(event, list);
  }

  framesOfType(type: string): SentFrame[] {
    return this.sent.filter((f) => f.type === type);
  }
}

interface JsonRpcResult {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: {
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
    tools?: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
    protocolVersion?: string;
    serverInfo?: { name: string };
    instructions?: string;
    [k: string]: unknown;
  };
  error?: { code: number; message: string };
}

const PASSWORD = 'mcp-pass-123';

let base = '';
let apiBase = '';
let cookie = '';
let server: Server;
let tokens: typeof import('../src/mcp/tokens.js');
let pending: typeof import('../src/mcp/pending.js');
let operators: typeof import('../src/mcp/operators.js');
let status: typeof import('../src/mcp/status.js');
let profilesMod: typeof import('../src/profiles.js');
let settingsMod: typeof import('../src/services/settings.js');
let auth: typeof import('../src/auth.js');

let profileId = '';
let secretReadonly = '';
let secretOperate = '';
let secretFull = '';

/** POST /mcp with a token's Authorization header. */
async function rpc(secret: string, method: string, params: Record<string, unknown> = {}, id: number | string | null = 1): Promise<{ status: number; body: JsonRpcResult | JsonRpcResult[] | Record<string, unknown> }> {
  const res = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as JsonRpcResult) : {} };
}

function toolText(body: JsonRpcResult): string {
  return body.result?.content?.[0]?.text ?? '';
}

function toolNames(res: { body: JsonRpcResult }): string[] {
  return (res.body.result?.tools ?? []).map((t) => t.name);
}

async function apiCall(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${apiBase}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', cookie, ...(init.headers ?? {}) },
  });
}

beforeAll(async () => {
  vi.resetModules();
  const express = (await import('express')).default;
  settingsMod = await import('../src/services/settings.js');
  auth = await import('../src/auth.js');
  profilesMod = await import('../src/profiles.js');
  tokens = await import('../src/mcp/tokens.js');
  pending = await import('../src/mcp/pending.js');
  operators = await import('../src/mcp/operators.js');
  status = await import('../src/mcp/status.js');
  const { mcpHttpRouter, mcpErrorHandler } = await import('../src/mcp/server.js');
  const { mcpApiRouter } = await import('../src/routes/mcp.js');

  settingsMod.saveSettings({ passwordHash: settingsMod.hashPassword(PASSWORD) });
  const profile = profilesMod.createProfile({
    name: 'box',
    host: 'box.example',
    port: 22,
    username: 'root',
    authType: 'password',
    password: 'p',
  });
  profileId = profile.id;

  secretReadonly = tokens.createMcpToken({ name: 'ro', scope: 'readonly', profileId }).secret;
  secretOperate = tokens.createMcpToken({ name: 'op', scope: 'operate', profileId }).secret;
  secretFull = tokens.createMcpToken({ name: 'full', scope: 'full', profileId, riskAcknowledged: true }).secret;

  const app = express();
  app.use(express.json());
  app.use('/mcp', mcpHttpRouter);
  app.use('/mcp', mcpErrorHandler);
  app.use('/api/mcp', auth.requireAuth, mcpApiRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp`;
  const token = auth.createSession(PASSWORD);
  if (!token) throw new Error('session not created');
  cookie = `sc_session=${token}`;
});

afterAll(async () => {
  pending.clearPendingApprovals();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dataDir, { recursive: true, force: true });
});

describe('mcp token store', () => {
  it('refuses the full scope without a risk acknowledgement', () => {
    expect(() => tokens.createMcpToken({ name: 'x', scope: 'full', profileId })).toThrow(/risk/);
  });

  it('refuses an unknown profile', () => {
    expect(() => tokens.createMcpToken({ name: 'x', scope: 'readonly', profileId: 'ghost' })).toThrow(/profile/i);
  });

  it('stores only the hash: the raw secret never reaches settings.json', () => {
    const raw = readFileSync(path.join(dataDir, 'settings.json'), 'utf8');
    expect(raw).not.toContain(secretReadonly);
    expect(raw).not.toContain(secretOperate);
    expect(raw).toContain('tokenHash');
  });

  it('verifies a known secret and nothing else', () => {
    expect(tokens.verifyMcpToken(secretReadonly)?.scope).toBe('readonly');
    expect(tokens.verifyMcpToken('sc_mcp_unknown')).toBeNull();
    expect(tokens.verifyMcpToken('nope')).toBeNull();
  });

  it('revocation is immediate', () => {
    const created = tokens.createMcpToken({ name: 'tmp', scope: 'readonly', profileId });
    expect(tokens.verifyMcpToken(created.secret)?.name).toBe('tmp');
    expect(tokens.revokeMcpToken(created.token.id)).toBe(true);
    expect(tokens.verifyMcpToken(created.secret)).toBeNull();
    expect(tokens.revokeMcpToken(created.token.id)).toBe(false);
  });
});

describe('mcp endpoint auth', () => {
  it('rejects requests without a token', async () => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(res.status).toBe(401);
  });

  it('rejects an unknown token', async () => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sc_mcp_wrong' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(res.status).toBe(401);
  });

  it('answers a malformed JSON body with a JSON-RPC parse error', async () => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${secretReadonly}` },
      body: '{not json',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as JsonRpcResult;
    expect(body.error?.code).toBe(-32700);
  });

  it('GET (an SSE stream) is not supported', async () => {
    const res = await fetch(base, { headers: { authorization: `Bearer ${secretReadonly}` } });
    expect(res.status).toBe(405);
  });
});

describe('mcp protocol', () => {
  it('initialize negotiates a supported protocol version and names the server', async () => {
    const { body } = (await rpc(secretReadonly, 'initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'test' } })) as { body: JsonRpcResult };
    expect(body.result?.protocolVersion).toBe('2025-03-26');
    expect(body.result?.serverInfo?.name).toBe('ssh-commander');
    expect(body.result?.instructions).toContain('box');
  });

  it('initialize falls back to the default version for an unknown one', async () => {
    const { body } = (await rpc(secretReadonly, 'initialize', { protocolVersion: '1999-01-01' })) as { body: JsonRpcResult };
    expect(body.result?.protocolVersion).toBe('2025-06-18');
  });

  it('ping answers an empty result', async () => {
    const { body } = (await rpc(secretReadonly, 'ping')) as { body: JsonRpcResult };
    expect(body.result).toEqual({});
  });

  it('an unknown method is a -32601 error', async () => {
    const { body } = (await rpc(secretReadonly, 'resources/list')) as { body: JsonRpcResult };
    expect(body.error?.code).toBe(-32601);
  });

  it('a notification gets 202 and no body', async () => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${secretReadonly}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(res.status).toBe(202);
  });

  it('tools/list per scope: readonly has no mutations, operate adds them, full adds exec', async () => {
    const ro = toolNames((await rpc(secretReadonly, 'tools/list')) as { body: JsonRpcResult });
    expect(ro).toContain('exec_readonly');
    expect(ro).toContain('read_file');
    expect(ro).toContain('docker_logs');
    expect(ro).not.toContain('write_file');
    expect(ro).not.toContain('docker_action');
    expect(ro).not.toContain('exec');
    expect(ro).not.toContain('web_search');
    expect(ro).not.toContain('list_servers');
    expect(ro).not.toContain('connect_server');
    expect(ro).not.toContain('write_memory');

    const op = toolNames((await rpc(secretOperate, 'tools/list')) as { body: JsonRpcResult });
    expect(op).toContain('write_file');
    expect(op).toContain('docker_action');
    expect(op).not.toContain('exec');

    const full = toolNames((await rpc(secretFull, 'tools/list')) as { body: JsonRpcResult });
    expect(full).toContain('exec');
  });

  it('tool schemas carry no multi-server `server` parameter', async () => {
    const { body } = (await rpc(secretOperate, 'tools/list')) as { body: JsonRpcResult };
    for (const tool of body.result?.tools ?? []) {
      expect(tool.inputSchema.properties).not.toHaveProperty('server');
    }
    const tools = body.result?.tools ?? [];
    const writeFile = tools.find((t) => t.name === 'write_file');
    expect(writeFile?.inputSchema.properties).toHaveProperty('path');
  });
});

describe('mcp tools/call policy', () => {
  it('runs an auto-runnable read tool (read_memory)', async () => {
    const { body } = (await rpc(secretReadonly, 'tools/call', { name: 'read_memory', arguments: {} })) as { body: JsonRpcResult };
    expect(body.result?.isError).toBeFalsy();
    expect(typeof toolText(body)).toBe('string');
  });

  it('a sensitive read in readonly is refused (no approval channel)', async () => {
    const { body } = (await rpc(secretReadonly, 'tools/call', { name: 'read_file', arguments: { path: '/srv/app/.env' } })) as { body: JsonRpcResult };
    expect(body.result?.isError).toBe(true);
    expect(toolText(body)).toMatch(/sensitive/i);
  });

  it('a mutation in readonly is refused with a scope hint', async () => {
    const { body } = (await rpc(secretReadonly, 'tools/call', { name: 'docker_action', arguments: { action: 'restart', target: 'web' } })) as { body: JsonRpcResult };
    expect(body.result?.isError).toBe(true);
    expect(toolText(body)).toMatch(/scope/i);
  });

  it('exec exists only in the full scope', async () => {
    const denied = (await rpc(secretOperate, 'tools/call', { name: 'exec', arguments: { command: 'ls' } })) as { body: JsonRpcResult };
    expect(denied.body.result?.isError).toBe(true);
    expect(toolText(denied.body)).toMatch(/full-access token/);

    const allowed = (await rpc(secretFull, 'tools/call', { name: 'exec', arguments: { command: 'ls /' } })) as { body: JsonRpcResult };
    expect(allowed.body.result?.isError).toBeFalsy();
    expect(toolText(allowed.body)).toContain('mock-exec-ok');
  });

  it('the allow-list guard still applies to exec_readonly in every scope', async () => {
    const { body } = (await rpc(secretFull, 'tools/call', { name: 'exec_readonly', arguments: { command: 'rm -rf /' } })) as { body: JsonRpcResult };
    expect(body.result?.isError).toBe(true);
    expect(toolText(body)).toMatch(/allow-list/);
  });

  it('a `server` argument naming another server is refused', async () => {
    const { body } = (await rpc(secretReadonly, 'tools/call', { name: 'list_dir', arguments: { path: '/', server: 'other-box' } })) as { body: JsonRpcResult };
    expect(body.result?.isError).toBe(true);
    expect(toolText(body)).toMatch(/bound to server 'box'/);
  });

  it('a `server` argument naming the bound server is accepted', async () => {
    const { body } = (await rpc(secretReadonly, 'tools/call', { name: 'read_file', arguments: { path: '/var/log/app.log', server: 'box' } })) as { body: JsonRpcResult };
    expect(body.result?.isError).toBeFalsy();
    expect(toolText(body)).toContain('mock-file-content');
  });

  it('an unknown tool is an error result, not a protocol error', async () => {
    const { body } = (await rpc(secretReadonly, 'tools/call', { name: 'no_such_tool', arguments: {} })) as { body: JsonRpcResult };
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).toBe(true);
  });

  it('missing params.name is a protocol-level -32602', async () => {
    const { body } = (await rpc(secretReadonly, 'tools/call', {})) as { body: JsonRpcResult };
    expect(body.error?.code).toBe(-32602);
  });

  it('an operate mutation without a connected operator fails closed', async () => {
    const { body } = (await rpc(secretOperate, 'tools/call', { name: 'write_file', arguments: { path: '/srv/app/conf.yml', content: 'x: 1' } })) as { body: JsonRpcResult };
    expect(body.result?.isError).toBe(true);
    expect(toolText(body)).toMatch(/no operator is connected/i);
  });
});

describe('mcp approval flow', () => {
  it('an operate mutation pends in the web UI and runs after approve', async () => {
    const operator = new FakeWs();
    operators.attachMcpOperator(operator as never, [pending.pendingFrame(), status.statusFrame()]);
    // The snapshot frames arrive on connect — the list is empty at this point.
    expect(operator.framesOfType('mcp_pending')[0]?.items).toEqual([]);

    const call = rpc(secretOperate, 'tools/call', { name: 'write_file', arguments: { path: '/srv/app/conf.yml', content: 'x: 1' } });
    // The pending frame with the call lands on the operator socket.
    await vi.waitFor(() => {
      const frames = operator.framesOfType('mcp_pending');
      const last = frames[frames.length - 1];
      expect(last?.items?.length).toBe(1);
      expect(last?.items?.[0]?.tool).toBe('write_file');
    });
    const frames = operator.framesOfType('mcp_pending');
    const item = frames[frames.length - 1]?.items?.[0] as { id: string; tokenName: string; profileName: string };
    expect(item.tokenName).toBe('op');
    expect(item.profileName).toBe('box');

    const decision = await apiCall(`/approvals/${item.id}`, { method: 'POST', body: JSON.stringify({ decision: 'approve' }) });
    expect(decision.status).toBe(200);

    const { body } = (await call) as { body: JsonRpcResult };
    expect(body.result?.isError).toBeFalsy();
    expect(toolText(body)).toMatch(/conf\.yml/);

    // The journal records the approved execution.
    const journal = (await (await apiCall('/audit')).json()) as { items: Array<{ tool: string; status: string; approved?: boolean }> };
    const record = journal.items.find((r) => r.tool === 'write_file' && r.status === 'ok');
    expect(record?.approved).toBe(true);

    operator.close();
  });

  it('a rejected call returns a rejection result to the client', async () => {
    const operator = new FakeWs();
    operators.attachMcpOperator(operator as never);

    const call = rpc(secretOperate, 'tools/call', { name: 'docker_action', arguments: { action: 'restart', target: 'web' } });
    await vi.waitFor(() => {
      const frames = operator.framesOfType('mcp_pending');
      const last = frames[frames.length - 1];
      expect(last?.items?.length).toBe(1);
    });
    const frames = operator.framesOfType('mcp_pending');
    const item = frames[frames.length - 1]?.items?.[0] as { id: string };
    const decision = await apiCall(`/approvals/${item.id}`, { method: 'POST', body: JSON.stringify({ decision: 'reject' }) });
    expect(decision.status).toBe(200);

    const { body } = (await call) as { body: JsonRpcResult };
    expect(body.result?.isError).toBe(true);
    expect(toolText(body)).toMatch(/rejected by the user/i);

    // An already-decided id is 404.
    const again = await apiCall(`/approvals/${item.id}`, { method: 'POST', body: JSON.stringify({ decision: 'approve' }) });
    expect(again.status).toBe(404);

    operator.close();
  });

  it('an approval expires with a timeout', async () => {
    vi.useFakeTimers();
    try {
      const promise = pending.requestMcpApproval({
        tokenId: 't-id',
        tokenName: 't',
        scope: 'operate',
        tool: 'write_file',
        args: {},
        profileId,
        profileName: 'box',
      });
      await vi.advanceTimersByTimeAsync(pending.MCP_APPROVAL_TIMEOUT_MS + 1000);
      await expect(promise).resolves.toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('mcp live status', () => {
  it('a request stamps lastSeenAt and pushes an mcp_status frame to operators', async () => {
    const operator = new FakeWs();
    operators.attachMcpOperator(operator as never);

    await rpc(secretReadonly, 'tools/list');
    // The broadcast is throttled (500 ms) — the trailing frame always lands.
    await vi.waitFor(() => {
      const frames = operator.framesOfType('mcp_status');
      expect(frames.length).toBeGreaterThan(0);
    });
    const frame = operator.framesOfType('mcp_status').at(-1) as { clients: Array<{ tokenName: string; lastSeenAt: number; inFlight: number }> };
    const client = frame.clients.find((c) => c.tokenName === 'ro');
    expect(client).toBeDefined();
    expect(client?.lastSeenAt).toBeGreaterThan(0);
    expect(client?.inFlight).toBe(0);

    operator.close();
  });

  it('GET /api/mcp/tokens carries the live activity for recently seen tokens', async () => {
    await rpc(secretOperate, 'ping');
    const body = (await (await apiCall('/tokens')).json()) as {
      tokens: Array<{ name: string; lastSeenAt?: number; inFlight?: number }>;
    };
    const op = body.tokens.find((t) => t.name === 'op');
    expect(op?.lastSeenAt).toBeGreaterThan(0);
    expect(op?.inFlight).toBe(0);
    // A token never used has no live fields at all.
    const fresh = tokens.createMcpToken({ name: 'idle-one', scope: 'readonly', profileId });
    const body2 = (await (await apiCall('/tokens')).json()) as {
      tokens: Array<{ name: string; lastSeenAt?: number }>;
    };
    expect(body2.tokens.find((t) => t.name === 'idle-one')?.lastSeenAt).toBeUndefined();
    tokens.revokeMcpToken(fresh.token.id);
  });

  it('revoked tokens disappear from the status snapshot', async () => {
    const created = tokens.createMcpToken({ name: 'gone-soon', scope: 'readonly', profileId });
    // A request through the endpoint stamps the activity registry.
    await rpc(created.secret, 'ping');
    const snapshot1 = status.statusFrame().clients;
    expect(snapshot1.some((c) => c.tokenName === 'gone-soon')).toBe(true);
    tokens.revokeMcpToken(created.token.id);
    const snapshot2 = status.statusFrame().clients;
    expect(snapshot2.some((c) => c.tokenName === 'gone-soon')).toBe(false);
  });

  it('the audit journal filters by token', async () => {
    const all = (await (await apiCall('/audit?limit=100')).json()) as { items: Array<{ tokenId: string }> };
    expect(all.items.length).toBeGreaterThan(0);
    const someTokenId = all.items[0].tokenId;
    const filtered = (await (await apiCall(`/audit?limit=100&tokenId=${encodeURIComponent(someTokenId)}`)).json()) as {
      items: Array<{ tokenId: string }>;
    };
    expect(filtered.items.length).toBeGreaterThan(0);
    for (const item of filtered.items) expect(item.tokenId).toBe(someTokenId);
    const none = (await (await apiCall('/audit?limit=100&tokenId=ghost')).json()) as { items: unknown[] };
    expect(none.items).toEqual([]);
  });
});

describe('mcp management api', () => {
  it('requires the web session', async () => {
    const res = await fetch(`${apiBase}/tokens`);
    expect(res.status).toBe(401);
  });

  it('lists tokens without secrets or hashes', async () => {
    const body = (await (await apiCall('/tokens')).json()) as { tokens: Array<Record<string, unknown>> };
    expect(body.tokens.length).toBeGreaterThanOrEqual(3);
    for (const token of body.tokens) {
      expect(token).not.toHaveProperty('tokenHash');
      expect(token).not.toHaveProperty('secret');
    }
  });

  it('creates a full token only with the risk acknowledgement', async () => {
    const denied = await apiCall('/tokens', {
      method: 'POST',
      body: JSON.stringify({ name: 'cli', scope: 'full', profileId }),
    });
    expect(denied.status).toBe(400);

    const created = await apiCall('/tokens', {
      method: 'POST',
      body: JSON.stringify({ name: 'cli', scope: 'full', profileId, riskAcknowledged: true }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { token: { id: string }; secret: string };
    expect(body.secret).toMatch(/^sc_mcp_/);
    expect(tokens.verifyMcpToken(body.secret)?.name).toBe('cli');

    const revoked = await apiCall(`/tokens/${body.token.id}`, { method: 'DELETE' });
    expect(revoked.status).toBe(200);
    expect(tokens.verifyMcpToken(body.secret)).toBeNull();
  });

  it('the journal is capped and newest-first', async () => {
    const body = (await (await apiCall('/audit?limit=5')).json()) as { items: Array<{ ts: number }> };
    expect(body.items.length).toBeLessThanOrEqual(5);
    for (let i = 1; i < body.items.length; i += 1) {
      expect(body.items[i - 1].ts).toBeGreaterThanOrEqual(body.items[i].ts);
    }
  });
});
