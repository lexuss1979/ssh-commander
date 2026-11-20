import type { ExecResult, Profile } from '../types.js';
import type { PromptLang } from './prompts.js';
import { aiStr } from './strings.js';
import { checkReadOnlyCommand } from './guard.js';
import { redactDockerEnv, redactSecrets } from './redact.js';
import { readMemory, writeMemory } from './memory.js';
import { exec, withSftp } from '../ssh/manager.js';
import {
  readFile as sftpReadFile,
  readdir as sftpReaddir,
  writeFile as sftpWriteFile,
  stat as sftpStat,
} from '../ssh/sftp.js';
import {
  inspect,
  listContainers,
  containerAction,
  pullImage,
  removeImage,
  runContainer,
  dockerExec,
} from '../services/docker.js';
import { runSecurityAudit } from '../services/security-audit.js';
import {
  assertNavigablePath,
  clampAgentLimit,
  diskUsageSnapshot,
  formatAgentDiskUsage,
  normalizeDiskPath,
  precheckNavigableDir,
  topFiles,
} from '../services/disk-usage.js';

/**
 * Shared executor of the server-addressed agent tools (the `runTool` switch of
 * AgentSession, docs/mcp-plan.md). Two callers with one implementation:
 *
 * - the web agent (ai/agent.ts) resolves the target server itself
 *   (multi-server dialogues) and calls this with the resolved profile;
 * - the MCP server (mcp/) calls this with the token's bound profile —
 *   the allow-list guard, secret redaction, timeouts and output caps are
 *   exactly the same code path for both.
 *
 * Session-bound tools (`list_servers`, `connect_server`, `web_search`) do not
 * live here: they are a web-agent concept and are never exposed over MCP.
 */

export const MAX_TOOL_OUTPUT = 12000;

/** The single tool result shape produced by every tool. */
export interface ToolRunResult {
  status: 'ok' | 'error';
  output: string;
  truncated: boolean;
}

/** Everything a server-addressed tool needs besides name and arguments. */
export interface ServerToolContext {
  profile: Profile;
  lang: PromptLang;
  /**
   * Sudo password for a privileged security_audit. Only the web agent has one
   * (WS `sudo_credentials`, session memory only); MCP never passes a password,
   * so privileged checks are impossible from an MCP token by construction.
   */
  sudoPassword?: string;
}

/**
 * The single egress point for server data: tool output goes from here
 * straight into the model context (i.e. to the external provider), the UI
 * and the dialogue persist. That is why secret redaction (ai/redact.ts)
 * happens here too, and strictly BEFORE truncation: a truncated PEM block
 * loses its trailing `-----END`, the marker it is recognized by.
 */
export function truncateToolOutput(text: string, lang: PromptLang): { output: string; truncated: boolean } {
  const safe = redactSecrets(text, lang);
  if (safe.length <= MAX_TOOL_OUTPUT) return { output: safe, truncated: false };
  return {
    output: `${safe.slice(0, MAX_TOOL_OUTPUT)}\n\n${aiStr(lang, 'outputTruncated', { n: MAX_TOOL_OUTPUT })}`,
    truncated: true,
  };
}

/**
 * Format a shell exec result for the model: the exit code is always
 * included, and a non-zero code is reported as an error so the model
 * sees the failure instead of a silent "ok".
 */
export function formatExecResult(
  result: ExecResult,
  lang: PromptLang,
): ToolRunResult {
  const body = [result.stdout, result.stderr].filter(Boolean).join('\n') || aiStr(lang, 'emptyOutput');
  const output = `${body}\n(exit code: ${result.code ?? 'unknown'})`;
  if (result.code !== 0) {
    return { status: 'error', ...truncateToolOutput(`${aiStr(lang, 'commandFailed')}\n${output}`, lang) };
  }
  return { status: 'ok', ...truncateToolOutput(output, lang) };
}

export async function runServerTool(
  ctx: ServerToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolRunResult> {
  const { profile, lang } = ctx;
  try {
    switch (name) {
      case 'exec_readonly': {
        const command = String(args.command ?? '');
        const guard = checkReadOnlyCommand(command);
        if (!guard.ok) {
          return { status: 'error', output: `${aiStr(lang, 'rejectedPrefix')}: ${guard.reason}`, truncated: false };
        }
        const result = await exec(profile, command, { timeoutMs: 60000 });
        return formatExecResult(result, lang);
      }
      case 'exec': {
        const command = String(args.command ?? '');
        const result = await exec(profile, command, { timeoutMs: 120000 });
        return formatExecResult(result, lang);
      }
      case 'read_file': {
        const path = String(args.path ?? '');
        const stat = await withSftp(profile, (sftp) => sftpStat(sftp, path));
        if ((stat.size ?? 0) > 256 * 1024) {
          return { status: 'error', output: aiStr(lang, 'fileTooLarge'), truncated: false };
        }
        const content = await withSftp(profile, (sftp) => sftpReadFile(sftp, path, 'utf8'));
        return { status: 'ok', ...truncateToolOutput(content, lang) };
      }
      case 'read_memory': {
        const content = readMemory(profile.id, lang);
        return {
          status: 'ok',
          ...truncateToolOutput(content ?? aiStr(lang, 'memoryAbsent'), lang),
        };
      }
      case 'write_memory': {
        // The prompt forbids writing secrets to memory, but that is only an
        // instruction: MEMORY.md outlives the session and is loaded into the
        // context on every start, so the content goes through the same
        // redaction.
        const content = redactSecrets(String(args.content ?? ''), lang);
        if (!content.trim()) {
          return { status: 'error', output: aiStr(lang, 'memoryEmptyContent'), truncated: false };
        }
        const { bytes } = writeMemory(profile.id, content, lang);
        return { status: 'ok', output: aiStr(lang, 'memoryUpdated', { n: bytes }), truncated: false };
      }
      case 'list_dir': {
        const path = String(args.path ?? '/');
        const entries = await withSftp(profile, (sftp) => sftpReaddir(sftp, path));
        const lines = entries.map((e) => {
          const a = e.attrs;
          const isDir = (a.mode & 0o170000) === 0o040000;
          return `${isDir ? 'd' : '-'} ${a.size ?? 0}\t${e.filename}`;
        });
        const output = lines.length ? lines.join('\n') : aiStr(lang, 'dirEmpty');
        return { status: 'ok', ...truncateToolOutput(output, lang) };
      }
      case 'write_file': {
        const path = String(args.path ?? '');
        const content = String(args.content ?? '');
        await withSftp(profile, (sftp) => sftpWriteFile(sftp, path, content));
        return { status: 'ok', output: aiStr(lang, 'fileWritten', { path, n: content.length }), truncated: false };
      }
      case 'docker_ps': {
        const containers = await listContainers(profile);
        const lines = containers.map((c) =>
          `${String(c.ID ?? c.ContainerID ?? '').slice(0, 12)} ${String(c.Image ?? '')} ${String(c.Status ?? '')} ${String(c.Names ?? '')}`,
        );
        return { status: 'ok', ...truncateToolOutput(lines.join('\n') || aiStr(lang, 'noContainers'), lang) };
      }
      case 'docker_logs': {
        const id = String(args.containerId ?? '');
        const tail = String(args.tail ?? '100');
        const result = await dockerExec(profile, ['logs', '--tail', tail, id], { timeoutMs: 60000 });
        const output = [result.stdout, result.stderr].filter(Boolean).join('\n') || aiStr(lang, 'noLogs');
        return { status: 'ok', ...truncateToolOutput(output, lang) };
      }
      case 'docker_inspect': {
        const target = String(args.target ?? '');
        const data = await inspect(profile, target);
        // Env values are redacted structurally, before any text matching:
        // `docker inspect` is the densest source of foreign secrets (the
        // app's entire .env in one piece), and variable names are more
        // reliable than regex.
        const safe = redactDockerEnv(data, lang);
        return { status: 'ok', ...truncateToolOutput(JSON.stringify(safe, null, 2), lang) };
      }
      case 'security_audit': {
        const sections = Array.isArray(args.sections)
          ? args.sections.map(String)
          : undefined;
        // privileged is set by the server, not trusted from the model: root
        // checks run only when the user entered a sudo password in the UI
        // (it lives in the session and is unavailable to the model). The
        // password is taken for the target server.
        const sudoPassword = ctx.sudoPassword;
        const output = await runSecurityAudit(profile, {
          sections,
          privileged: sudoPassword != null,
          sudoPassword,
          lang,
        });
        return { status: 'ok', ...truncateToolOutput(output, lang) };
      }
      case 'disk_usage': {
        // The du/find commands are assembled by the service from a
        // validated path (shq) — no arbitrary shell reaches the tool, the
        // exec_readonly allow-list is not involved (same as security_audit).
        // A path outside the navigation rules is a regular tool_result with
        // text — the loop keeps going.
        let path: string;
        try {
          path = assertNavigablePath(normalizeDiskPath(String(args.path ?? '/')));
        } catch (err) {
          return { status: 'error', output: String((err as Error).message), truncated: false };
        }
        const limit = clampAgentLimit(args.limit);
        // One precheck for both calls (otherwise two independent SFTP-stats
        // per tool call); transport/permissions are a regular tool_result,
        // the loop keeps going.
        try {
          await precheckNavigableDir(profile, path);
        } catch (err) {
          return { status: 'error', output: String((err as Error).message), truncated: false };
        }
        const skipPrecheck = { skipPrecheck: true };
        // Directories are the main result; files on failure (no find/stat)
        // degrade to an explanatory line, without failing the whole tool.
        const [snap, files] = await Promise.allSettled([
          diskUsageSnapshot(profile, path, skipPrecheck),
          topFiles(profile, path, limit, skipPrecheck),
        ]);
        if (snap.status === 'rejected') {
          return { status: 'error', output: String((snap.reason as Error).message), truncated: false };
        }
        if (files.status === 'rejected') {
          return {
            status: 'ok',
            ...truncateToolOutput(
              formatAgentDiskUsage(
                path,
                snap.value,
                [],
                limit,
                aiStr(lang, 'diskFilesUnavailable', { message: (files.reason as Error).message }),
                lang,
              ),
              lang,
            ),
          };
        }
        return {
          status: 'ok',
          ...truncateToolOutput(formatAgentDiskUsage(path, snap.value, files.value.files, limit, undefined, lang), lang),
        };
      }
      case 'docker_action': {
        const action = String(args.action ?? '');
        const target = String(args.target ?? '');
        let output = '';
        switch (action) {
          case 'start':
          case 'stop':
          case 'restart':
            output = await containerAction(profile, action, target);
            break;
          case 'rm':
            output = await containerAction(profile, 'rm', target);
            break;
          case 'pull':
            output = await pullImage(profile, String(args.image ?? ''));
            break;
          case 'rmi':
            output = await removeImage(profile, target);
            break;
          case 'run':
            output = await runContainer(profile, {
              image: String(args.image ?? ''),
              name: args.name ? String(args.name) : undefined,
              ports: Array.isArray(args.ports) ? args.ports.map(String) : [],
              env: Array.isArray(args.env) ? args.env.map(String) : [],
              command: args.command ? String(args.command) : undefined,
            });
            break;
          default:
            return { status: 'error', output: aiStr(lang, 'unknownDockerAction', { action }), truncated: false };
        }
        return { status: 'ok', output: output || aiStr(lang, 'done'), truncated: false };
      }
      default:
        return { status: 'error', output: aiStr(lang, 'unknownTool', { name }), truncated: false };
    }
  } catch (err) {
    const msg = String((err as Error).message ?? err);
    return { status: 'error', output: `${aiStr(lang, 'errorPrefix')}: ${msg}`, truncated: false };
  }
}
