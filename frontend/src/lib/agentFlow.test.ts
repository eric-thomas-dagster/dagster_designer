import { describe, expect, it } from 'vitest';
import { mainLines, addFlowStep, branchesOf, branchName, conditionOf, detailsOf, flowPicture, flowProblem, goalOf, INPUT, modelOf, modelsIn, moveFlowStep, readsFrom, removeFlowStep, renameFlowStep, rulesOf, settleBranches, STEP_GROUPS, STEP_KINDS, stepsOf, toId, withGoal, withDetails, withModel, withChange } from './agentFlow';
import { AGENT_STARTERS, EMPTY_AGENT, isOneAgent, ONE_AGENT, startFrom } from './agentStarters';
import { movesLines } from './movesLines';

const openai = { connection: '', provider: 'openai', model: 'gpt-5.4-mini', apiKeyEnvVar: 'OPENAI_API_KEY' };
const claude = { connection: 'ai', provider: 'anthropic', model: 'claude-haiku', apiKeyEnvVar: '' };
const starter = (id: string) => AGENT_STARTERS.find((s) => s.id === id)!;

describe('ready-made agents', () => {
  it.each(AGENT_STARTERS.filter((s) => !['documents', 'slack', 'ask_data'].includes(s.id) && !s.runs))('$id is ready as soon as there is a model', (s) => {
    expect(flowProblem(startFrom(s, openai))).toBeNull();
    expect(flowProblem(startFrom(s, claude))).toBeNull();
    expect(flowProblem(s.settings)).toBe('Pick an AI model.');
  });

  it('asks for what only the person can say', () => {
    // The ones about runs get theirs when they are opened.
    for (const id of ['documents', 'slack', 'ask_data', 'failed_run', 'morning_health']) expect(flowProblem(startFrom(starter(id), openai))).toMatch(/Tick at least one place/);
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
    expect([a.steps[0].router.api_key_env_var, a.steps[0].specialists[2].model, a.steps[0].model]).toEqual(['OPENAI_API_KEY', 'gpt-5.4-mini', undefined]);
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
    expect(modelsIn(a)).toEqual(['gpt-5.4-mini']);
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

  const chain = { steps: [{ id: 'a', op: 'llm_call' }, { id: 'b', op: 'llm_call', source: 'a' }, { id: 'c', op: 'llm_call', source: 'b' }] };
  const wires = (a: any) => stepsOf(a).map((s) => `${s.id}<${readsFrom(s).join('+')}`).join(' ');

  it('moves a step and keeps the chain a chain', () => {
    expect(wires(moveFlowStep(chain, 2, 1))).toBe('a<source c<a b<c');
    expect(wires(moveFlowStep(chain, 0, 1))).toBe('b<source a<b c<a');
    expect(wires(moveFlowStep(chain, 0, 2))).toBe('b<source c<b a<c');
    expect(wires(moveFlowStep(chain, 2, 0))).toBe('c<source a<c b<a');
    expect(moveFlowStep(chain, 0, 3)).toBe(chain);
  });

  it('leaves what steps read alone when only the order changes', () => {
    const a = { steps: [{ id: 'a', op: 'llm_call' }, { id: 'b', op: 'llm_call', source: 'a' }, { id: 'c', op: 'llm_call', source: 'a' }] };
    expect(wires(moveFlowStep(a, 2, 1))).toBe('a<source c<a b<a');
  });

  it('leaves other branches alone when a step moves into one', () => {
    const a = { steps: [{ id: 'draft', op: 'llm_call' }, { id: 'message', op: 'llm_call', source: 'draft' }, { id: 'posts', op: 'llm_call', source: 'message' }, { id: 'email', op: 'llm_call', source: 'message' }] };
    expect(wires(moveFlowStep(a, 0, 2))).toBe('message<source posts<message draft<posts email<message');
  });

  it('never lets a step read a later one, wherever it is moved', () => {
    const flows = [wired, ...AGENT_STARTERS.map((s) => s.settings)];
    for (const f of flows) for (let i = 0; i < f.steps.length; i++) for (let j = 0; j < f.steps.length; j++) {
      const steps = stepsOf(moveFlowStep(f, i, j));
      expect(steps.map((s) => s.id).sort()).toEqual(stepsOf(f).map((s) => s.id).sort());
      steps.forEach((s, n) => expect([INPUT, ...steps.slice(0, n).map((x) => x.id)]).toEqual(expect.arrayContaining([...readsFrom(s), ...(s.when?.source ? [s.when.source] : [])])));
    }
  });

  it('puts a new step between two others', () => {
    expect(wires(addFlowStep(chain, 'llm_call', 1))).toBe('a<source answer<a b<answer c<b');
    expect(wires(addFlowStep(chain, 'llm_call', 0))).toBe('answer<source a<answer b<a c<b');
  });

  it('knows one agent from a pipeline of steps', () => {
    expect([ONE_AGENT, EMPTY_AGENT, ...AGENT_STARTERS].filter(isOneAgent).map((s) => s.id)).toEqual(['one', 'documents', 'slack', 'ask_data', 'health', 'failed_run', 'morning_health']);
    expect(flowProblem({ ...ONE_AGENT.settings, source: { kind: 'literal', text: 'Hi' } })).toBe('Tick at least one place where "Answer" can look things up.');
    const ready = { ...ONE_AGENT.settings, source: { kind: 'literal', text: 'Hi' }, steps: [{ ...ONE_AGENT.settings.steps[0], mcp_servers: [{ server_resource_key: 'x' }] }] };
    expect(flowProblem(ready)).toBe('Say what "Answer" should do, in its instructions.');
  });

  it('asks what a new step should do', () => {
    const a = addFlowStep(startFrom(starter('summary'), openai), 'critique_loop');
    expect(flowProblem(a)).toBe('Say what "Draft" should do, in its instructions.');
    expect(flowProblem({ ...a, steps: a.steps.map((s: any) => (s.id === 'draft' ? { ...s, drafter: { ...s.drafter, system_prompt: 'Write it' } } : s)) })).toBeNull();
  });

  it('draws a step after everything it reads', () => {
    expect(flowPicture(stepsOf(wired)).map((p) => [p.id, p.column, p.row])).toEqual([['a', 1, 0], ['b', 2, 0], ['c', 3, 0], ['d', 3, 1]]);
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

describe('the kinds of steps', () => {
  it('lists every kind once', () => {
    expect(STEP_GROUPS.flatMap((g) => g.ops).sort()).toEqual(Object.keys(STEP_KINDS).sort());
  });

  it('has a way on for each outcome, and says what is missing', () => {
    const a = addFlowStep({ source: { kind: 'literal', text: 'x' }, steps: [], outputs: { assets: [] } }, 'decide');
    const step = stepsOf(a)[0];
    expect(branchesOf(step)).toEqual(['yes', 'no']);
    expect(flowProblem(a)).toMatch(/Say when/);
    expect(branchName({ id: 'c', op: 'approve' }, 'false')).toBe('Rejected');
  });

  it('carries on after a rejection only when there is a way on for it', () => {
    const base = { steps: [{ id: 'ok', op: 'approve', on_reject: 'stop' }, { id: 'send', op: 'llm_call', source: 'ok' }] };
    expect(settleBranches(base, base)).toBe(base);
    const split = { steps: [...base.steps, { id: 'redo', op: 'llm_call', source: 'ok', when: { source: 'ok', field: 'approved', equals: 'false' } }] };
    const [gate, send] = stepsOf(settleBranches(split, base));
    expect(gate.on_reject).toBe('continue');
    expect(send.when).toMatchObject({ source: 'ok', field: 'approved', equals: 'true' });
  });

  it('keeps a goal apart from what it works with', () => {
    expect(goalOf(withGoal('Plan a trip'))).toBe('Plan a trip');
    expect(withGoal('Plan a trip').goal_template).toContain('{text}');
    expect(goalOf(withGoal('Sum up {text} now'))).toBe('Sum up {text} now');
    expect(goalOf(withGoal(''))).toBe('');
  });
});

describe('rules for rows', () => {
  it.each([
    [[{ column: 'n', test: '>', value: '3' }], false, 'n > 3'],
    [[{ column: 'first name', test: '==', value: 'A "b" \\ c' }], false, '`first name` == "A \\"b\\" \\\\ c"'],
    [[{ column: 'a', test: 'contains', value: 'x and y' }, { column: 'ok', test: '!=', value: 'true' }], true, 'a.astype("str").str.contains("x and y", case=False, regex=False) or ok != True'],
  ])('writes and reads back %j', (rules, any, written) => {
    expect(conditionOf(rules, any)).toBe(written);
    expect(rulesOf(written)).toEqual({ rules, any });
  });

  it('keeps text that looks like a number or a yes', () => {
    for (const written of ['code == "5"', 'code == "true" and n > 3', 'code == "5" or code == 5']) {
      const read = rulesOf(written)!;
      expect(conditionOf(read.rules, read.any)).toBe(written);
    }
    expect(conditionOf([{ column: 'zip', test: '==', value: '01234' }])).toBe('zip == "01234"'); // not a number in Python
    expect(conditionOf([{ column: 'n', test: '==', value: '0' }, { column: 'x', test: '<', value: '-0.5' }])).toBe('n == 0 and x < -0.5');
  });

  it('leaves alone what it cannot show', () => {
    expect(rulesOf('a > 1 and b < 2 or c == 3')).toBeNull();
    expect(rulesOf('a.isna()')).toBeNull();
    expect(rulesOf('a > 1 and ')).toBeNull();
    expect(conditionOf([{ column: ' ', test: '==', value: 'x' }])).toBe('');
  });
});

it('leaves out a line that only repeats a longer way, but never a choice', () => {
  const line = (from: string, to: string, branch?: string) => ({ id: `${from}>${to}`, from, to, branch });
  const kept = mainLines([line('source', 'sort'), line('sort', 'expert', 'broken'), line('sort', 'reply'), line('expert', 'reply'), line('source', 'who'), line('who', 'reply'), line('who', 'alert'), line('reply', 'alert'), line('sort', 'alert', 'refund')]);
  expect(kept.map((l) => l.id)).toEqual(['source>sort', 'sort>expert', 'expert>reply', 'source>who', 'who>reply', 'reply>alert', 'sort>alert']);
  // Every step after a choice carries it, so without this each would have its own line from the choice.
  const way = mainLines([line('sort', 'look', 'bad'), line('sort', 'cause', 'bad'), line('sort', 'fix', 'bad'), line('look', 'cause'), line('cause', 'fix'), line('sort', 'ticket', 'minor')]);
  expect(way.map((l) => l.id)).toEqual(['sort>look', 'look>cause', 'cause>fix', 'sort>ticket']);
});

describe('other words in a step’s instructions', () => {
  const a = { steps: [{ id: 'x', op: 'claude_code', system_prompt: 'Read it.\nBe kind.' }, { id: 'y', op: 'llm_call', system_prompt: 'Read it.' }] };
  it('changes only that step, one edit after the other, and adds at the end', () => {
    const b = withChange(a, { step: 'x', edits: [{ field: 'system_prompt', find: 'Read it.', replace: 'Read it once.' }, { field: 'system_prompt', find: '', replace: 'Be brief.' }] });
    expect(b.steps[0].system_prompt).toBe('Read it once.\nBe kind.\nBe brief.');
    expect(b.steps[1]).toEqual(a.steps[1]);
  });
  it('leaves out what isn’t there any more', () => {
    expect(withChange(a, { step: 'x', edits: [{ field: 'system_prompt', find: 'gone', replace: 'z' }] })).toEqual(a);
  });
});
