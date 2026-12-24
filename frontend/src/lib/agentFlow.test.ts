import { describe, expect, it } from 'vitest';
import { addFlowStep, detailsOf, flowProblem, INPUT, modelOf, modelsIn, readsFrom, removeFlowStep, renameFlowStep, STEP_KINDS, stepsOf, toId, withDetails, withModel } from './agentFlow';
import { AGENT_STARTERS, EMPTY_AGENT, startFrom } from './agentStarters';
import { movesLines } from './movesLines';

const openai = { connection: '', provider: 'openai', model: 'gpt-4o-mini', apiKeyEnvVar: 'OPENAI_API_KEY' };
const claude = { connection: 'ai', provider: 'anthropic', model: 'claude-haiku', apiKeyEnvVar: '' };
const starter = (id: string) => AGENT_STARTERS.find((s) => s.id === id)!;

describe('ready-made agents', () => {
  it.each(AGENT_STARTERS.filter((s) => !['documents', 'health'].includes(s.id)))('$id is ready as soon as there is a model', (s) => {
    expect(flowProblem(startFrom(s, openai))).toBeNull();
    expect(flowProblem(startFrom(s, claude))).toBeNull();
    expect(flowProblem(s.settings)).toBe('Pick an AI model.');
  });

  it('asks for what only the person can say', () => {
    expect(flowProblem(startFrom(starter('documents'), openai))).toMatch(/Tick at least one place/);
    expect(flowProblem(startFrom(EMPTY_AGENT, openai))).toBe('Say what goes in.');
  });

  it('reads only what comes before it, and shows every step', () => {
    for (const s of [...AGENT_STARTERS, EMPTY_AGENT]) {
      const steps = stepsOf(s.settings);
      steps.forEach((step, i) => expect([INPUT, ...steps.slice(0, i).map((x) => x.id)]).toEqual(expect.arrayContaining(readsFrom(step))));
      expect(s.settings.outputs.assets).toEqual(steps.map((x) => x.id));
      expect(new Set([...steps.map((x) => x.id), toId(s.name)]).size).toBe(steps.length + 1);
    }
  });
});

describe('the model', () => {
  it('is the same everywhere a model runs, with the key only when there is no connection', () => {
    const a = startFrom(starter('inbox'), openai);
    expect([a.steps[0].router.api_key_env_var, a.steps[0].specialists[2].model, a.steps[0].model]).toEqual(['OPENAI_API_KEY', 'gpt-4o-mini', undefined]);
    const b = withModel(a, claude);
    expect(JSON.stringify(b)).not.toContain('api_key_env_var');
    expect([b.llm_resource_key, ...modelsIn(b)]).toEqual(['ai', 'anthropic/claude-haiku']);
    expect(modelOf(b)).toMatchObject({ connection: 'ai', provider: 'anthropic', model: 'anthropic/claude-haiku' });
    expect(withModel(b, modelOf(b))).toEqual(b);
  });

  it('leaves a detail that happens to be called "model" alone', () => {
    const schema = { type: 'object', properties: { model: { type: 'string' } } };
    const a = withModel({ steps: [{ id: 'x', op: 'extract', model: '', output_schema: schema }] }, openai);
    expect(a.steps[0].output_schema).toEqual(schema);
  });
});

describe('changing steps', () => {
  it.each(Object.keys(STEP_KINDS))('adds a "%s" step that reads the one before it', (op) => {
    const a = addFlowStep(startFrom(starter('summary'), openai), op);
    const added = stepsOf(a)[2];
    expect(readsFrom(added)).toContain('to_do');
    expect(a.outputs.assets).toHaveLength(3);
    expect(modelsIn(a)).toEqual(['gpt-4o-mini']);
    expect(modelOf(a).apiKeyEnvVar).toBe('OPENAI_API_KEY');
    // NVIDIA's own model names have a slash in them, which is not the provider.
    const nvidia = withModel(a, { connection: '', provider: 'nvidia_nim', model: 'meta/llama-3.1-70b-instruct', apiKeyEnvVar: 'NVIDIA_NIM_API_KEY' });
    expect(modelOf(nvidia)).toMatchObject({ provider: 'nvidia_nim', model: 'nvidia_nim/meta/llama-3.1-70b-instruct', apiKeyEnvVar: 'NVIDIA_NIM_API_KEY' });
    expect(withModel(nvidia, modelOf(nvidia))).toEqual(nvidia);
  });

  const wired = {
    asset_name_prefix: 'p', source: { kind: 'literal', text: 'x' },
    steps: [
      { id: 'a', op: 'llm_call', model: 'm' },
      { id: 'b', op: 'llm_call', model: 'm', source: 'a' },
      { id: 'c', op: 'synthesize', model: 'm', sources: ['a', 'b'], when: { source: 'b', contains: 'x' } },
      { id: 'd', op: 'llm_call', model: 'm', inputs: { one: { from: 'b' }, two: { literal: 'b' } } },
    ],
    outputs: { assets: ['b', 'c'], text_sinks: [{ from: 'b', path: 'b.txt' }] },
  };

  it('renames a step everywhere it is named', () => {
    const a = renameFlowStep(wired, 'b', 'z');
    expect(a.steps.map((s: any) => s.id)).toEqual(['a', 'z', 'c', 'd']);
    expect([a.steps[2].sources, a.steps[2].when.source, a.steps[3].inputs]).toEqual([['a', 'z'], 'z', { one: { from: 'z' }, two: { literal: 'b' } }]);
    expect(a.outputs).toEqual({ assets: ['z', 'c'], text_sinks: [{ from: 'z', path: 'b.txt' }] });
    expect(renameFlowStep(wired, 'b', 'a')).toBe(wired);
    expect(renameFlowStep(wired, 'b', INPUT)).toBe(wired);
  });

  it('closes the gap when a step goes, and always keeps something to show', () => {
    const a = removeFlowStep(wired, 'b');
    expect([a.steps[1].sources, a.steps[1].when.source, a.steps[2].inputs.one.from]).toEqual([['a'], 'a', 'a']);
    expect(a.outputs).toEqual({ assets: ['c'], text_sinks: [] });
    expect(removeFlowStep({ ...wired, outputs: { assets: ['a'] } }, 'a').outputs.assets).toEqual(['d']);
    expect(readsFrom(removeFlowStep(wired, 'a').steps[0])).toEqual([INPUT]);
  });

  it('draws the canvas again only when the steps or what they read change', () => {
    const { outputs: _o, ...rest } = wired;
    const say = { ...wired, steps: wired.steps.map((s) => ({ ...s, system_prompt: 'new' })) };
    expect(movesLines(wired, say)).toBe(false);
    expect(movesLines(rest, { ...rest, steps: rest.steps.slice(1) })).toBe(true);
    expect(movesLines(wired, { ...wired, source: { kind: 'upstream_asset', upstream_asset_key: 'orders' } })).toBe(true);
  });
});

it('keeps optional details optional and what it cannot show', () => {
  const schema = { type: 'object', required: ['a'], properties: { a: { type: 'string', enum: ['x'] }, b: { type: 'number' }, c: { type: 'object', properties: {} } } };
  expect(withDetails(schema, detailsOf(schema))).toEqual(schema);
  const more = withDetails(schema, [...detailsOf(schema), { name: 'd', type: 'array', description: 'All of them', schema: {} }]);
  expect(more.required).toEqual(['a', 'd']);
  expect(more.properties.d).toEqual({ type: 'array', items: { type: 'string' }, description: 'All of them' });
});

it('turns what someone types into a name that loads', () => {
  expect([toId('To do!'), toId('2nd look'), toId('  ')]).toEqual(['to_do', 'n_2nd_look', '']);
});
