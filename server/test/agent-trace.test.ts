import { describe, expect, it } from 'vitest';
// The agent trace grouping — pure TypeScript without React/DOM, covered by the
// server runner directly (the chart-spec.test.ts precedent).
import { groupTurnTraces, traceActivity, traceCounts } from '../../web/src/agent-trace.js';

interface Call {
  callId: string;
}

interface Msg {
  id: number;
  role: string;
  content?: string;
  toolCalls?: Call[];
}

const call = (callId: string): Call => ({ callId });
const ids = (calls: Call[] | undefined): string[] => (calls ?? []).map((c) => c.callId);

describe('groupTurnTraces', () => {
  it('merges the calls of consecutive tool-only steps into one group', () => {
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
    expect(traces.owners.get('d')).toBe(2);
  });

  it('a reply between calls closes the run and the next calls get their own group', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant', toolCalls: [call('a'), call('b')] },
      { id: 3, role: 'assistant', content: 'Авторизация проходит — проверяю отправку.' },
      { id: 4, role: 'assistant', toolCalls: [call('c')] },
    ];
    const traces = groupTurnTraces(messages);

    expect([...traces.groups.keys()]).toEqual([2, 4]);
    expect(ids(traces.groups.get(2))).toEqual(['a', 'b']);
    expect(ids(traces.groups.get(4))).toEqual(['c']);
    expect(traces.owners.get('c')).toBe(4);
  });

  it('calls of a message with text belong to a group of their own, below that text', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant', toolCalls: [call('a')] },
      { id: 3, role: 'assistant', content: 'Проверю ещё и очередь.', toolCalls: [call('b')] },
      { id: 4, role: 'assistant', content: 'Готово.' },
    ];
    const traces = groupTurnTraces(messages);

    expect([...traces.groups.keys()]).toEqual([2, 3]);
    expect(ids(traces.groups.get(2))).toEqual(['a']);
    expect(ids(traces.groups.get(3))).toEqual(['b']);
    expect(traces.owners.get('b')).toBe(3);
  });

  it('a text-only message after calls closes the run without a new group', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant', toolCalls: [call('a')] },
      { id: 3, role: 'assistant', content: 'Ответ.' },
    ];
    const traces = groupTurnTraces(messages);

    expect([...traces.groups.keys()]).toEqual([2]);
    expect(traces.groups.size).toBe(1);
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
  });

  it('a turn without calls produces no group', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant', content: 'Ответ.' },
    ];
    const traces = groupTurnTraces(messages);

    expect(traces.groups.size).toBe(0);
    expect(traces.owners.size).toBe(0);
  });

  it('a notice between steps neither opens nor closes the run', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant', toolCalls: [call('a')] },
      { id: 3, role: 'notice', content: 'Контекст сокращён.' },
      { id: 4, role: 'assistant', toolCalls: [call('b')] },
    ];
    const traces = groupTurnTraces(messages);

    expect([...traces.groups.keys()]).toEqual([2]);
    expect(ids(traces.groups.get(2))).toEqual(['a', 'b']);
  });

  it('whitespace-only content does not split a run', () => {
    const messages: Msg[] = [
      { id: 1, role: 'user' },
      { id: 2, role: 'assistant', toolCalls: [call('a')] },
      { id: 3, role: 'assistant', content: '   \n  ' },
      { id: 4, role: 'assistant', toolCalls: [call('b')] },
    ];
    const traces = groupTurnTraces(messages);

    expect([...traces.groups.keys()]).toEqual([2]);
    expect(ids(traces.groups.get(2))).toEqual(['a', 'b']);
  });
});

describe('traceCounts', () => {
  it('counts statuses and keeps decided pending calls out of "waiting"', () => {
    const calls = [
      { callId: 'a', status: 'ok' },
      { callId: 'b', status: 'error' },
      { callId: 'c', status: 'rejected' },
      { callId: 'd', status: 'pending' },
      { callId: 'e', status: 'pending' },
      { callId: 'f', status: 'running' },
    ];
    const counts = traceCounts(calls, new Set(['e']));

    expect(counts).toEqual({ total: 6, done: 1, failed: 1, rejected: 1, waiting: 1 });
  });
});

describe('traceActivity', () => {
  const running = { callId: 'a', name: 'read_file', status: 'running' };

  it('names the call in flight', () => {
    expect(traceActivity([running], true, new Set())).toEqual({ kind: 'tool', name: 'read_file' });
  });

  it('is plain work when no call runs', () => {
    const done = { callId: 'a', name: 'read_file', status: 'ok' };
    expect(traceActivity([done], true, new Set())).toEqual({ kind: 'busy' });
  });

  it('waits for the user instead of claiming activity', () => {
    const pending = { callId: 'a', name: 'exec', status: 'pending' };
    expect(traceActivity([pending], true, new Set())).toBeNull();
  });

  it('an approved call is already executing', () => {
    const pending = { callId: 'a', name: 'exec', status: 'pending' };
    expect(traceActivity([pending], true, new Set(['a']))).toEqual({ kind: 'tool', name: 'exec' });
  });

  it('a settled group has no activity', () => {
    const done = { callId: 'a', name: 'read_file', status: 'ok' };
    expect(traceActivity([done], false, new Set())).toBeNull();
  });

  it('an empty group has no activity', () => {
    expect(traceActivity([], true, new Set())).toBeNull();
  });
});
