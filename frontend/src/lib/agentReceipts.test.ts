import { describe, expect, it } from 'vitest';
import { answerOf, callName, ratedIn, sinceTheChange } from './agentReceipts';

const run = (id: string, version: string | null) => ({ run_id: id, at: 0, ok: true, cost: null, seconds: null, tokens: null, cost_known: true, steps: {}, version });
const says = (good: boolean) => ({ good, note: '', at: '' });

describe('what people thought of the answers', () => {
  const runs = [run('e', 'v2'), run('d', 'v2'), run('c', 'v1'), run('b', 'v1'), run('a', null)];
  it('counts only the rated ones', () => {
    expect(ratedIn(runs, { e: says(true), c: says(false), old: says(true) })).toEqual({ good: 1, of: 2 });
    expect(ratedIn(runs, undefined)).toEqual({ good: 0, of: 0 });
  });
  it('compares before and after its instructions changed, when both were rated', () => {
    expect(sinceTheChange(runs, { e: says(true), d: says(true), c: says(false), b: says(true) })).toEqual({ now: { good: 2, of: 2 }, before: { good: 1, of: 2 } });
    expect(sinceTheChange(runs, { e: says(true) })).toBeNull();
    expect(sinceTheChange([run('a', null)], { a: says(true) })).toBeNull();
  });
});

it('names a tool the way a person would', () => expect(callName('mcp__docs__search_knowledge')).toBe('Docs search knowledge'));
it('takes the last thing said as the answer, not the yes or no', () => {
  const step = (id: string, op: string, text: string) => ({ id, asset: id, op, state: 'done' as const, cost: null, text });
  expect(answerOf([step('look', 'tool_use_loop', 'x'), step('write', 'llm_call', 'the answer'), step('ok', 'approve', 'yes')])?.id).toBe('write');
  expect(answerOf([])).toBeNull();
});
