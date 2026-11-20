import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';

/**
 * MCP call journal (docs/mcp-plan.md): `data/mcp-audit.json`, the project's
 * canonical store pattern (zod + tmp/rename + corrupt-guard, the sample is
 * `ai/usage.ts`). One record per tools/call — token, tool, outcome — so the
 * user can always see what an external coding agent did through which token.
 *
 * Unlike ai-usage this is not money: it is capped (the newest MAX_RECORDS
 * records) and shown as a recent-calls list in Settings → MCP.
 */

export type McpAuditStatus = 'ok' | 'error' | 'rejected' | 'timeout' | 'forbidden' | 'no_operator' | 'busy';

export interface McpAuditRecord {
  id: string;
  ts: number;
  tokenId: string;
  tokenName: string;
  scope: 'readonly' | 'operate' | 'full';
  profileId: string;
  tool: string;
  status: McpAuditStatus;
  /** True when a mutation ran after a web-UI approval. */
  approved?: boolean;
  durationMs: number;
}

const MAX_RECORDS = 500;

const recordSchema = z.object({
  id: z.string().min(1),
  ts: z.number().int().nonnegative(),
  tokenId: z.string().min(1),
  tokenName: z.string(),
  scope: z.enum(['readonly', 'operate', 'full']),
  profileId: z.string(),
  tool: z.string(),
  status: z.enum(['ok', 'error', 'rejected', 'timeout', 'forbidden', 'no_operator', 'busy']),
  approved: z.boolean().optional(),
  durationMs: z.number().int().nonnegative(),
});

const storeSchema = z.object({ records: z.array(recordSchema).default([]) });

let cache: McpAuditRecord[] | null = null;
// Broken file → warn + start empty (a reference journal, same compromise as
// ai/pricing.ts): tool calls must not fail because an old file went bad.
let broken = false;

function storePath(): string {
  return path.join(config.dataDir, 'mcp-audit.json');
}

function load(): McpAuditRecord[] {
  if (cache === null) {
    try {
      const raw = fs.readFileSync(storePath(), 'utf8');
      cache = storeSchema.parse(JSON.parse(raw)).records;
      broken = false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('mcp-audit store is unreadable, starting empty:', err);
        broken = true;
      }
      cache = [];
    }
  }
  return cache;
}

function persist(records: McpAuditRecord[]): void {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${storePath()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ records }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, storePath());
  cache = records;
}

export type McpAuditInput = Omit<McpAuditRecord, 'id'>;

/** Appends a record; journal errors never break the tool call itself. */
export function recordMcpCall(input: McpAuditInput): void {
  const record: McpAuditRecord = { id: randomUUID(), ...input };
  try {
    const next = [record, ...load()].slice(0, MAX_RECORDS);
    persist(next);
  } catch (err) {
    console.warn('mcp: failed to append audit record:', err);
    // Do not retry into a broken store on every call within this process.
    if (broken) cache = [];
  }
}

/** Newest first. */
export function recentMcpCalls(limit: number): McpAuditRecord[] {
  return load().slice(0, Math.max(1, Math.min(limit, MAX_RECORDS)));
}
