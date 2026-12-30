import { expect, it } from 'vitest';
import { alwaysRun, asItIs, givenIn, modelsLike, whyNot, withOtherWay } from './whatIf';

const agent = { asset_name_prefix: 'inbox', steps: [
  { id: 'sort', op: 'classify', source: 'source' },
  { id: 'reply', op: 'llm_call', source: 'sort', system_prompt: 'Be kind.', model: 'anthropic/claude-haiku-4-5-20251001', when: { step: 'sort', equals: 'refund' } },
] };
const last = (sort: any) => ({ at: 1, run_id: 'r', steps: { sort, reply: { state: 'done', text: 'Dear' } } }) as any;

it('changes one step and nothing else', () => {
  const to = withOtherWay(agent, 'reply', { instructions: 'Be short.', model: 'anthropic/claude-sonnet-5-6' });
  expect(to.steps[1]).toEqual({ ...agent.steps[1], system_prompt: 'Be short.', model: 'anthropic/claude-sonnet-5-6' });
  expect(to.steps[0]).toBe(agent.steps[0]);
  expect(asItIs(to.steps[1])).toEqual({ instructions: 'Be short.', model: 'anthropic/claude-sonnet-5-6' });
  expect(alwaysRun(to, 'reply').steps[1]).not.toHaveProperty('when');
  expect(to.steps[1]).toHaveProperty('when'); // what is kept still has it
});

it('needs all that the step read', () => {
  expect(whyNot(agent, 'reply', last({ state: 'done', text: 'refund', picked: 'refund' }))).toBeNull();
  expect(whyNot(agent, 'reply', last({ state: 'skipped' }))).toBeNull();
  expect(whyNot(agent, 'reply', last({ state: 'done', text: 'a long', cut: true }))).toMatch(/isn’t all there/);
  expect(whyNot(agent, 'reply', null)).toMatch(/Run it first/);
  expect(whyNot(agent, 'sort', last({ state: 'done', text: 'refund' }))).toMatch(/Only a step/);
  expect(givenIn(last({ state: 'done', text: 'refund', picked: 'refund' }))).toEqual({ sort: { text: 'refund', picked: 'refund' }, reply: { text: 'Dear', picked: undefined } });
});

it('offers Claude models for a Claude step, the one it has included', () => {
  const offered = modelsLike('anthropic/claude-haiku-4-5-20251001');
  expect(offered[0]).toEqual({ id: 'anthropic/claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5 (now)' });
  expect(offered.map((m) => m.id)).toContain('anthropic/claude-sonnet-5-6');
  expect(modelsLike('claude-opus-5-6')[0]).toEqual({ id: 'claude-opus-5-6', label: 'Claude Opus 5.6 (now)' });
  expect(modelsLike('gpt-5.4-mini')).toEqual([]);
  expect(modelsLike('bedrock/claude-x')).toEqual([]);
});
