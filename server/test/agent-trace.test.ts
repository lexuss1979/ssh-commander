import { describe, expect, it } from 'vitest';
// The agent trace grouping — pure TypeScript without React/DOM, covered by the
// server runner directly (the chart-spec.test.ts precedent).
import { groupTurnTraces } from '../../web/src/agent-trace.js';

interface Call {
  callId: string;
}

interface Msg {
  id: number;
  role: string;
  toolCalls?: Call[];
}

const call = (callId: string): Call => ({ callId });
const ids = (calls: Call[] | undefined): string[] => (calls ?? []).map((c) => c.callId);

describe('groupTurnTraces', () => {
  it('merges the calls of all assistant messages of one turn into the first group', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant', toolCalls: [call('a'), call('b')] },
      { id: 3, role: 'assistant', toolCalls: [call('c')] },
      { id: 4, role: 'assistant', toolCalls: [call('d')] },
    ];
    const traces = groupTurnTraces(messages);

    expect(traces.groups.size).toBe(1);
    expect(ids(traces.groups.get(2))).toEqual(['a', 'b', 'c', 'd']);
    expect(traces.groups.has(3)).toBe(false);
    expect(traces.groups.has(4)).toBe(false);
    expect(traces.owners.get('c')).toBe(2);
    expect(traces.owners.get('d')).toBe(2);
  });

  it('starts a new group at every user message', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant', toolCalls: [call('a')] },
      { id: 3, role: 'assistant', toolCalls: [call('b')] },
      { id: 4, role: 'user' },
      { id: 5, role: 'assistant', toolCalls: [call('c')] },
    ];
    const traces = groupTurnTraces(messages);

    expect([...traces.groups.keys()]).toEqual([2, 5]);
    expect(ids(traces.groups.get(2))).toEqual(['a', 'b']);
    expect(ids(traces.groups.get(5))).toEqual(['c']);
    expect(traces.owners.get('c')).toBe(5);
  });

  it('a turn without calls produces no group', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant' },
      { id: 3, role: 'assistant' },
    ];
    const traces = groupTurnTraces(messages);

    expect(traces.groups.size).toBe(0);
    expect(traces.owners.size).toBe(0);
  });

  it('a notice between steps neither opens nor closes the turn', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant', toolCalls: [call('a')] },
      { id: 3, role: 'notice' },
      { id: 4, role: 'assistant', toolCalls: [call('b')] },
    ];
    const traces = groupTurnTraces(messages);

    expect([...traces.groups.keys()]).toEqual([2]);
    expect(ids(traces.groups.get(2))).toEqual(['a', 'b']);
  });

  it('a text-only assistant message before the first call does not own the group', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant' },
      { id: 3, role: 'assistant', toolCalls: [call('a')] },
    ];
    const traces = groupTurnTraces(messages);

    expect(traces.groups.has(2)).toBe(false);
    expect(ids(traces.groups.get(3))).toEqual(['a']);
    expect(traces.owners.get('a')).toBe(3);
  });

  it('keeps every call exactly once, even with repeated ids in different turns', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant', toolCalls: [call('x'), call('x')] },
      { id: 3, role: 'assistant', toolCalls: [call('x')] },
    ];
    const traces = groupTurnTraces(messages);

    expect(ids(traces.groups.get(2))).toEqual(['x', 'x', 'x']);
  });
});
