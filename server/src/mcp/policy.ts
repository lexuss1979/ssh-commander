import { buildToolDefs } from '../ai/tools.js';
import { isAutoRunnable } from '../ai/tools.js';
import type { PromptLang } from '../ai/prompts.js';
import type { McpTokenScope } from '../services/settings.js';

/**
 * MCP access policy (docs/mcp-plan.md): which of the shared agent tools
 * (ai/tool-run.ts) an MCP token may call, and whether a specific call runs
 * automatically, waits for an approval in the web UI, or is refused outright.
 *
 * Deliberately NOT exposed over MCP under any scope:
 * - `list_servers` — enumerates all the app's servers; an MCP token is bound
 *   to exactly one and must not learn about the others;
 * - `connect_server` — multi-server escalation inside one session;
 * - `write_memory` — MEMORY.md belongs to the web agent's sessions;
 * - `web_search` — a paid feature of the web agent's provider account.
 *
 * The classification reuses `isAutoRunnable` (sensitive reads such as
 * `.env` are NOT auto), so the boundary matches the web agent's. Where it is
 * deliberately stricter: in `operate` every mutation waits for an approval
 * (the web agent's `needed` mode auto-runs low-risk ones) — a coding agent's
 * context contains untrusted text, so the bar is higher.
 */

/** Read-only tools of the shared runner, in the readonly scope. */
export const MCP_READONLY_TOOLS = new Set([
  'exec_readonly',
  'read_file',
  'read_memory',
  'list_dir',
  'docker_ps',
  'docker_logs',
  'docker_inspect',
  'security_audit',
  'disk_usage',
]);

/** Structured mutations (operate scope). */
export const MCP_OPERATE_TOOLS = new Set(['write_file', 'docker_action']);

/** Arbitrary shell — only with an explicitly acknowledged full-access token. */
export const MCP_FULL_TOOLS = new Set(['exec']);

export function toolsForScope(scope: McpTokenScope): Set<string> {
  switch (scope) {
    case 'full':
      return new Set([...MCP_READONLY_TOOLS, ...MCP_OPERATE_TOOLS, ...MCP_FULL_TOOLS]);
    case 'operate':
      return new Set([...MCP_READONLY_TOOLS, ...MCP_OPERATE_TOOLS]);
    default:
      return new Set(MCP_READONLY_TOOLS);
  }
}

export type McpCallDecision =
  | { decision: 'auto' }
  | { decision: 'approve' }
  | { decision: 'forbidden'; reason: string };

export function classifyMcpCall(
  scope: McpTokenScope,
  name: string,
  args: Record<string, unknown>,
): McpCallDecision {
  if (!toolsForScope(scope).has(name)) {
    return {
      decision: 'forbidden',
      reason:
        `Tool '${name}' is not available at the '${scope}' scope of this token. ` +
        (name === 'exec'
          ? 'Arbitrary shell requires a full-access token (Settings → MCP).'
          : "Check tools/list for what this token may call."),
    };
  }
  // Full access: only the approval pause is off — the exec_readonly
  // allow-list, redaction and timeouts stay in place for every scope.
  if (scope === 'full') return { decision: 'auto' };
  // A read-only call without signs of reading secrets runs automatically in
  // every scope (same rule as the web agent).
  if (isAutoRunnable(name, args)) return { decision: 'auto' };
  // A sensitive read (read_file .env, exec_readonly with secret paths) is
  // auto-runnable nowhere: in `operate` it goes through an approval, in
  // `readonly` there is no approval channel at all — refuse with a hint.
  if (scope === 'readonly') {
    return {
      decision: 'forbidden',
      reason:
        'This call reads a sensitive path and is not auto-runnable; the readonly scope has no approval flow. ' +
        'Use an operate/full token (Settings → MCP) or ask the user.',
    };
  }
  return { decision: 'approve' };
}

/** MCP tool format: name, description, JSON Schema of the arguments. */
export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Tool definitions for tools/list. Built from the shared bilingual
 * definitions (ai/tools.ts) with the multi-server `server` parameter
 * stripped — an MCP token is bound to one server and cannot redirect a call
 * anywhere else (a `server` argument is validated separately at call time).
 */
export function mcpToolDefs(scope: McpTokenScope, lang: PromptLang = 'en'): McpToolDef[] {
  const allowed = toolsForScope(scope);
  return buildToolDefs(lang)
    .filter((t) => allowed.has(t.function.name))
    .map((t) => {
      const { server: _server, ...properties } = (t.function.parameters ?? {}).properties as Record<
        string,
        unknown
      >;
      return {
        name: t.function.name,
        description: t.function.description,
        inputSchema: {
          type: 'object',
          properties,
          ...(Array.isArray((t.function.parameters ?? {}).required)
            ? { required: ((t.function.parameters ?? {}).required as string[]).filter((r) => r !== 'server') }
            : {}),
        },
      };
    });
}
