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
