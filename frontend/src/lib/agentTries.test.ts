// @vitest-environment jsdom
import { isKept, keepTold } from './agentTry';
import { beforeEach, describe, expect, it } from 'vitest';
import { changesFrom, changingTools, earlierTries, onlyLooking, rememberTry } from './agentTries';

const agent = { asset_name_prefix: 'brief' };
const one = (n: number) => ({ at: `t${n}`, steps: [{ id: 'answer', op: 'llm_call', system_prompt: `v${n}` }], answers: {}, ok: true });

describe('earlier tries', () => {
  beforeEach(() => localStorage.clear());
  it('keeps the last ten of each agent, newest first', () => {
    for (let n = 0; n < 12; n++) rememberTry('p', agent, one(n));
    expect(earlierTries('p', agent).map((t) => t.at)).toEqual(['t11', 't10', 't9', 't8', 't7', 't6', 't5', 't4', 't3', 't2']);
    expect(earlierTries('p', { asset_name_prefix: 'other' })).toEqual([]);
    localStorage.setItem('dd-tries:p:brief', '{oops');
    expect(earlierTries('p', agent)).toEqual([]);
  });
  it('says what is different', () => {
    const then = [{ id: 'answer', op: 'llm_call', system_prompt: 'Be short.\nUse names.', model: 'a' }, { id: 'check', op: 'verify' }];
    expect(changesFrom(then, [{ id: 'answer', op: 'llm_call', system_prompt: 'Be long.\nUse names.', model: 'b' }])).toEqual(['Answer: 2 lines of the instructions and other settings', 'With Check']);
    expect(changesFrom(then, then)).toEqual([]);
  });
});

it('can be tried without changing anything', () => {
  const allowed_tools = ['WebSearch', 'Read', 'Edit', 'Bash(git *)', 'mcp__claude_ai_Gmail__search_threads', 'mcp__claude_ai_Gmail__create_draft', 'mcp__claude_ai_Notion', 'mcp__shop__*'];
  const a = { steps: [{ id: 'x', op: 'claude_code', source: 'source', allowed_tools }] };
  expect(changingTools(a)).toEqual(['Edit', 'Bash(git *)', 'mcp__claude_ai_Gmail__create_draft', 'mcp__claude_ai_Notion']);
  expect(onlyLooking(a).steps[0].system_prompt).toContain('show in full what you would have written');
  expect(onlyLooking(a).steps[0].allowed_tools).toEqual(['WebSearch', 'Read', 'mcp__claude_ai_Gmail__search_threads', 'mcp__shop__*']);
});

describe('what was said to a step', () => {
  it('goes at the end of its instructions, once it is kept', () => {
    const steps = [{ id: 'write', system_prompt: 'Write it.\n' }, { id: 'send' }];
    const told = { step: 'write', words: 'At most 80 words.' };
    expect(isKept(steps, told)).toBe(false);
    const after = keepTold(steps, told);
    expect(after).toEqual([{ id: 'write', system_prompt: 'Write it.\n\nAt most 80 words.' }, { id: 'send' }]);
    expect(isKept(after, told)).toBe(true);
    expect(keepTold(steps, { step: 'send', words: 'Politely.' })[1].system_prompt).toBe('Politely.');
  });
});
