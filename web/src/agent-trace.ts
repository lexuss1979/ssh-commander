// Grouping of tool calls for the agent panel. The agent answers in several
// model steps, and a step may both say something and call tools; calls that
// sit between two replies belong together, but a reply must not be swallowed
// by a group that came before it.
//
// The rule: a group is a maximal run of consecutive tool calls that no reply
// interrupts. A user message closes the run, an assistant message with text
// closes it too (its own calls, if any, open the next one). So the feed reads
// top to bottom: calls · text · calls · text — the same order the agent
// produced them in.
//
// Pure module without React/DOM — covered by server/test/agent-trace.test.ts
// (the chart-spec.test.ts precedent).

export interface TraceCallLike {
  callId: string;
  /** Tool name — for the live activity line. */
  name?: string;
  /** Call status — for the counts and the live activity line. */
  status?: string;
}

export interface TraceMessageLike<C extends TraceCallLike> {
  id: number;
  role: string;
  content?: string;
  toolCalls?: C[];
}

export interface TurnTraces<C extends TraceCallLike> {
  /** The message that renders the group (the first message of the run) → all calls of the run, in order. */
  groups: Map<number, C[]>;
  /** Call id → the id of the message that renders its group. */
  owners: Map<string, number>;
}

/**
 * A run ends at a user message and at an assistant reply with text; the calls
 * of the message that carries the text start a new run owned by that message,
 * so the group stays right below the text that introduced it.
 */
export function groupTurnTraces<C extends TraceCallLike, M extends TraceMessageLike<C>>(
  messages: M[],
): TurnTraces<C> {
  const groups = new Map<number, C[]>();
  const owners = new Map<string, number>();
  let run: C[] | null = null;
  let runOwner = -1;

  for (const message of messages) {
    if (message.role === 'user') {
      run = null;
      continue;
    }
    // A notice neither opens nor closes a run.
    if (message.role !== 'assistant') continue;

    const hasText = typeof message.content === 'string' && message.content.trim().length > 0;
    if (hasText) run = null;

    const calls = message.toolCalls ?? [];
    if (calls.length === 0) continue;

    if (!run) {
      run = [];
      runOwner = message.id;
      groups.set(runOwner, run);
    }
    for (const call of calls) {
      run.push(call);
      owners.set(call.callId, runOwner);
    }
  }

  return { groups, owners };
}

export interface TraceCounts {
  total: number;
  done: number;
  failed: number;
  rejected: number;
  /** Pending calls that still wait for an answer — an approved one is already executing. */
  waiting: number;
}

/** The summary line of a group; "waiting" excludes calls the user already decided on. */
export function traceCounts<C extends TraceCallLike>(
  tools: C[],
  decided: ReadonlySet<string>,
): TraceCounts {
  const counts: TraceCounts = { total: tools.length, done: 0, failed: 0, rejected: 0, waiting: 0 };
  for (const tool of tools) {
    if (tool.status === 'ok') counts.done += 1;
    else if (tool.status === 'error') counts.failed += 1;
    else if (tool.status === 'rejected') counts.rejected += 1;
    else if (tool.status === 'pending' && !decided.has(tool.callId)) counts.waiting += 1;
  }
  return counts;
}

/** What the header says is happening now: a call in flight, or plain work. */
export type TraceActivity = { kind: 'busy' } | { kind: 'tool'; name: string };

/**
 * The live operation of a running group. A call in flight names itself; while
 * the model composes the next step there is no call, only "working". A call
 * that waits for the user is not activity — the header already shows that.
 */
export function traceActivity<C extends TraceCallLike>(
  tools: C[],
  live: boolean,
  decided: ReadonlySet<string>,
): TraceActivity | null {
  if (!live) return null;
  const last = tools[tools.length - 1];
  if (!last) return null;
  if (last.status === 'running') return { kind: 'tool', name: last.name ?? '' };
  if (last.status === 'pending') {
    return decided.has(last.callId) ? { kind: 'tool', name: last.name ?? '' } : null;
  }
  return { kind: 'busy' };
}
