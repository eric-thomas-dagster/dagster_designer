import { describe, expect, it } from 'vitest';
import { layoutLeftToRight } from './graphLayout';
import { drawnLast, giveSpecialist, giveTool, inOrder, insertStep, isSaved, joinSteps, partSteps, saveResult, takeTool, toolsOn, topToBottom, usesOn } from './agentCanvas';
import { branchFor, changeFlowStep, flowProblem, INPUT, linesOf, readsFrom, removeFlowStep, renameFlowStep, settleBranches, stepAdvice, stepsOf } from './agentFlow';
import { AGENT_STARTERS, EMPTY_AGENT } from './agentStarters';

type Settings = Record<string, any>;
const ids = (a: Settings) => stepsOf(a).map((s) => s.id);
const reads = (a: Settings, id: string) => readsFrom(stepsOf(a).find((s) => s.id === id)!);
const two = insertStep(EMPTY_AGENT.settings, 'classify', 'answer').settings; // source > answer > category

describe('an agent on its canvas', () => {
  it('adds a step after another, and in between two', () => {
    expect(ids(two)).toEqual(['answer', 'category']);
    expect(reads(two, 'category')).toEqual(['answer']);
    const { settings, id } = insertStep(two, 'extract', 'answer', 'category');
    expect(ids(settings)).toEqual(['answer', id, 'category']);
    expect([reads(settings, id), reads(settings, 'category')]).toEqual([['answer'], [id]]);
    expect(settings.outputs.assets).toEqual(ids(settings));
    const first = insertStep(two, 'synthesize', INPUT, 'answer');
    expect(ids(first.settings)[0]).toBe(first.id);
    expect(reads(first.settings, 'answer')).toEqual([first.id]);
  });

  it('puts a step in between when the next one never said what it reads', () => {
    const silent = { steps: [{ id: 'a', op: 'llm_call', model: 'm' }], outputs: { assets: ['a'] } };
    const { settings, id } = insertStep(silent, 'llm_call', INPUT, 'a');
    expect(reads(settings, 'a')).toEqual([id]);
  });

  it('goes on from every answer when each specialist handles a share of a list, whichever was picked', () => {
    const after = (perItem: boolean) => {
      const team = { steps: [{ id: 'replies', op: 'route', source: INPUT, model: 'm', per_item: perItem, specialists: [{ name: 'orders' }, { name: 'billing' }] }], outputs: { assets: ['replies'] } };
      const { settings, id } = insertStep(team, 'llm_call', 'replies', undefined, 'orders');
      return branchFor(stepsOf(settings).find((s) => s.id === id)!, stepsOf(settings))?.branch;
    };
    expect([after(true), after(false)]).toEqual([undefined, 'orders']);
  });

  it('joins steps: one that combines reads one more, any other reads that instead', () => {
    const branch = insertStep(two, 'synthesize', 'answer').settings;
    const both = joinSteps(branch, 'category', 'summary') as Settings;
    expect(reads(both, 'summary')).toEqual(['answer', 'category']);
    expect(reads(joinSteps(both, INPUT, 'category') as Settings, 'category')).toEqual([INPUT]);
  });

  it('puts steps in an order they can run in, and refuses a circle', () => {
    const apart = partSteps(two, 'answer', 'category')!;
    const turned = joinSteps(apart, 'category', 'answer') as Settings;
    expect(ids(turned)).toEqual(['category', 'answer']);
    expect(turned.outputs.assets).toEqual(['category', 'answer']);
    expect(joinSteps(two, 'category', 'answer')).toMatch(/circle/);
    expect(joinSteps(two, 'answer', 'answer')).toMatch(/circle/);
    expect(typeof joinSteps(two, 'answer', INPUT)).toBe('string');
  });

  it('takes a line away, but always leaves something to read', () => {
    expect(reads(partSteps(two, 'answer', 'category')!, 'category')).toEqual([INPUT]);
    expect(partSteps(two, INPUT, 'answer')).toBeNull();
  });

  it('leaves the ready-made agents as they are when putting them in order', () => {
    for (const s of AGENT_STARTERS) expect(inOrder(s.settings)).toEqual(s.settings);
  });

  it('saves the results that are wanted, and at least one', () => {
    const one = saveResult(two, 'answer', false);
    expect([isSaved(one, 'answer'), isSaved(one, 'category')]).toEqual([false, true]);
    expect(saveResult(one, 'category', false)).toBe(one);
    expect(saveResult(one, 'answer', true).outputs.assets).toEqual(['answer', 'category']);
  });

  it('turns a step that only writes into one that looks things up, once it gets a tool', () => {
    const given = giveTool({ ...two, steps: stepsOf(two).map((s) => ({ ...s, system_prompt: 'Be brief.' })) }, 'answer', 'github');
    const step = stepsOf(given)[0];
    expect(step).toMatchObject({ id: 'answer', op: 'tool_use_loop', system_prompt: 'Be brief.', source: INPUT, mcp_servers: [{ server_resource_key: 'github' }] });
    expect(toolsOn([], step)).toEqual([{ name: 'github', tool: 'github' }]);
    expect(toolsOn([], stepsOf(takeTool(given, 'answer', 'github'))[0])).toEqual([]);
    expect(toolsOn([], { id: 'r', op: 'route', specialists: [{ mcp_servers: [{ server_resource_key: 'github' }] }] })).toEqual([{ name: 'github' }]);
  });

  it('says what each step signs in with, next to its tools', () => {
    const at = (component_type: string, attributes: Settings) => ({ id: attributes.resource_key, component_type, attributes }) as any;
    const project = [at('x.LiteLLMResourceComponent', { resource_key: 'company_ai' }), at('x.SnowflakeResourceComponent', { resource_key: 'warehouse' }),
      at('x.MCPServerResourceComponent', { resource_key: 'github', login_resource_key: 'warehouse' })];
    const a = { llm_resource_key: 'company_ai' };
    const uses = (s: Settings) => usesOn(project, a, { id: 's', ...s } as any).map((u) => (u.connection ? `connection ${u.name}` : u.name));
    expect(uses({ op: 'llm_call', model: 'm' })).toEqual(['connection company_ai']);
    expect(uses({ op: 'llm_call', model: 'm', api_key_env_var: 'MY_KEY' })).toEqual([]);
    expect(uses({ op: 'filter' })).toEqual([]);
    expect(uses({ op: 'route', specialists: [{ name: 'a', model: 'm' }] })).toEqual(['connection company_ai']);
    expect(uses({ op: 'component', attributes: { warehouse_resource_key: 'warehouse' } })).toEqual(['connection warehouse']);
    expect(uses({ op: 'tool_use_loop', model: 'm', mcp_servers: [{ server_resource_key: 'github' }] })).toEqual(['github › warehouse', 'connection company_ai']);
    expect(usesOn(project, {}, { id: 's', op: 'llm_call', model: 'm' } as any)).toEqual([]);
  });
});

describe('one step with several ways on', () => {
  const step = (a: Settings, id: string) => stepsOf(a).find((s) => s.id === id)!;
  const lines = (a: Settings) => linesOf(stepsOf(a)).map((l) => l.from + (l.branch ? `:${l.branch}` : '') + `>${l.to}`);
  const team = insertStep(EMPTY_AGENT.settings, 'route', 'answer').settings; // source > answer > handled
  const refunds = insertStep(team, 'llm_call', 'handled', undefined, 'specialist_1').settings; // … > answer_2
  const sorted = changeFlowStep(two, 'category', { labels: ['urgent', 'normal'] });
  const urgent = insertStep(sorted, 'llm_call', 'category', undefined, 'urgent').settings;

  it('starts with two specialists, and a step can wait for one of them', () => {
    expect(step(team, 'handled').specialists.map((s: Settings) => s.name)).toEqual(['specialist_1', 'specialist_2']);
    expect(step(refunds, 'answer_2')).toMatchObject({ source: 'handled', when: { source: 'handled', field: 'selected_specialist', equals: 'specialist_1', on_skip: 'empty' } });
    expect(lines(refunds)).toEqual(['source>answer', 'answer>handled', 'handled:specialist_1>answer_2']);
  });

  it('passes on what was sorted, also when that changes', () => {
    expect(step(urgent, 'answer_2')).toMatchObject({ source: 'answer', when: { source: 'category', field: 'label', equals: 'urgent' } });
    expect(lines(urgent)).toEqual(['source>answer', 'answer>category', 'category:urgent>answer_2']);
    const between = insertStep(urgent, 'extract', 'answer', 'category').settings;
    expect(step(between, 'answer_2').source).toBe('details');
  });

  it('leaves out what follows a step that is left out, and runs what combines them', () => {
    const { settings, id } = insertStep(refunds, 'extract', 'answer_2');
    expect(step(settings, id).when).toEqual({ source: 'answer_2', field: 'skipped', falsy: true, on_skip: 'empty' });
    const other = insertStep(settings, 'llm_call', 'handled', undefined, 'specialist_2');
    const end = insertStep(other.settings, 'synthesize', id);
    expect(step(end.settings, end.id).when.source).toBe(id);
    expect(stepAdvice(step(end.settings, end.id), stepsOf(end.settings))).toMatch(/only one/);
    const both = joinSteps(end.settings, other.id, end.id) as Settings;
    expect(step(both, end.id).when).toBeUndefined();
    expect(joinSteps(both, 'handled', end.id, 'specialist_1')).toMatch(/combines/);
  });

  it('puts a step in between on one way on', () => {
    const { settings, id } = insertStep(refunds, 'extract', 'handled', 'answer_2', 'specialist_1');
    expect(branchFor(step(settings, id))).toEqual({ from: 'handled', branch: 'specialist_1' });
    expect(lines(settings)).toContain(`${id}>answer_2`);
    // And closes the gap again.
    expect(lines(settleBranches(removeFlowStep(settings, id), settings))).toEqual(lines(refunds));
  });

  it('joins to another way on, to all of it, or not at all', () => {
    expect(lines(joinSteps(refunds, 'handled', 'answer_2', 'specialist_2') as Settings)).toContain('handled:specialist_2>answer_2');
    expect(lines(joinSteps(refunds, 'handled', 'answer_2') as Settings)).toContain('handled>answer_2');
    const apart = partSteps(refunds, 'handled', 'answer_2')!;
    expect(lines(apart)).toContain('source>answer_2');
    expect(step(apart, 'answer_2').when).toBeUndefined();
    expect(joinSteps(refunds, 'answer_2', 'handled')).toMatch(/circle/);
  });

  it('draws the ways on of an agent that AI wrote without `field`, and keeps them', () => {
    const guard = (equals: string, source = 'kind') => ({ source, equals, on_skip: 'empty' });
    const short: Settings = { steps: [
      { id: 'kind', op: 'classify', source: 'source', model: 'm', labels: ['broken', 'refund'] },
      { id: 'fix', op: 'route', source: 'source', when: guard('broken'), router: { model: 'm' }, specialists: [{ name: 'app' }, { name: 'api' }] },
      { id: 'decide', op: 'debate', source: 'source', when: guard('refund') },
      { id: 'yes', op: 'llm_call', source: 'decide', model: 'm', when: guard('yes', 'decide') },
    ] };
    expect(lines(short)).toEqual(['source>kind', 'kind:broken>fix', 'kind:refund>decide', 'decide>yes']);
    expect(settleBranches(short)).toBe(short);
    const named = settleBranches(changeFlowStep(short, 'kind', { labels: ['outage', 'refund'] }), short);
    expect(lines(named)).toContain('kind:outage>fix');
  });

  it('keeps up with other names, and says when a way on is gone', () => {
    const named = settleBranches(changeFlowStep(urgent, 'category', { labels: ['now', 'normal'] }), urgent);
    expect(branchFor(step(named, 'answer_2'))!.branch).toBe('now');
    expect(lines(renameFlowStep(urgent, 'category', 'kind'))).toContain('kind:urgent>answer_2');
    const told = (a: Settings) => ({ ...a, source: { kind: 'literal', text: 'Hi' }, steps: stepsOf(a).map((s) => (s.op === 'llm_call' ? { ...s, system_prompt: 'Reply.' } : s)) });
    const gone = settleBranches(changeFlowStep(urgent, 'category', { labels: ['normal', 'low', 'later'] }), urgent);
    expect(flowProblem(told(gone))).toMatch(/waits for "Urgent"/);
    expect(flowProblem(told(refunds))).toMatch(/handles/);
  });

  it('leaves the ready-made agents and conditions written by hand alone', () => {
    for (const s of AGENT_STARTERS) expect(settleBranches(s.settings)).toBe(s.settings);
    const own = changeFlowStep(two, 'category', { when: { source: 'answer', contains: 'yes' } });
    expect(settleBranches(own)).toBe(own);
    expect(step(joinSteps(own, INPUT, 'category') as Settings, 'category').when).toEqual({ source: 'answer', contains: 'yes' });
  });

  it('gives a tool to one specialist', () => {
    const given = step(giveSpecialist(team, 'handled', 'specialist_2', 'github'), 'handled');
    expect(given.specialists.map((s: Settings) => s.mcp_servers?.length ?? 0)).toEqual([0, 1]);
  });

  it('draws the ways on from top to bottom, whichever was added first', () => {
    const last = insertStep(team, 'extract', 'handled', undefined, 'specialist_2');
    const both = insertStep(last.settings, 'llm_call', 'handled', undefined, 'specialist_1');
    const steps = stepsOf(insertStep(both.settings, 'synthesize', last.id).settings);
    const order = topToBottom(steps, (s) => (s.specialists ?? []).map((x: Settings) => x.name));
    const at = layoutLeftToRight(order.map((id) => ({ id, width: 190, height: 74, group: 'agent' })), drawnLast(linesOf(steps), order));
    expect(at.get(both.id)!.y).toBeLessThan(at.get(last.id)!.y);
  });
});
