// Grouping of tool calls for the agent panel: one user turn renders a single
// trace, no matter how many model steps produced calls. The agent loop ends a
// model response per API step, so a single question yields several assistant
// messages, each with its own tool_calls — rendering them per message produced
// a stack of "2 actions · 2 actions · 1 action" headers.
//
// Pure module without React/DOM — covered by server/test/agent-trace.test.ts
// (the chart-spec.test.ts precedent).

export interface TraceCallLike {
  callId: string;
}

export interface TraceMessageLike<C extends TraceCallLike> {
  id: number;
  role: string;
  toolCalls?: C[];
}

export interface TurnTraces<C extends TraceCallLike> {
  /** The message that renders the group (the first assistant message with calls) → all calls of the turn, in order. */
  groups: Map<number, C[]>;
  /** Call id → the id of the message that renders its group. */
  owners: Map<string, number>;
}

/**
 * One user turn — every assistant message between two user messages. The first
 * message with calls owns the group (the trace keeps its place in the feed, right
 * after that message's text); the calls of the following messages join it in
 * order. A user message closes the turn, so the next question starts a new group.
 */
export function groupTurnTraces<C extends TraceCallLike, M extends TraceMessageLike<C>>(
  messages: M[],
): TurnTraces<C> {
  const groups = new Map<number, C[]>();
  const owners = new Map<string, number>();
  let ownerId: number | null = null;

  for (const message of messages) {
    if (message.role === 'user') {
      ownerId = null;
      continue;
    }
    // A notice or a text-only reply neither opens nor closes a turn.
    if (message.role !== 'assistant' || !message.toolCalls || message.toolCalls.length === 0) {
      continue;
    }
    if (ownerId === null) {
      ownerId = message.id;
      groups.set(ownerId, []);
    }
    const bucket = groups.get(ownerId);
    if (!bucket) continue;
    for (const call of message.toolCalls) {
      bucket.push(call);
      owners.set(call.callId, ownerId);
    }
  }

  return { groups, owners };
}
