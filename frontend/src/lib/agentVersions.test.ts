import { describe, expect, it } from 'vitest';
import type { AgentVersions } from '@/services/api';
import type { AgentRun } from './agentHistory';
import { differences, goingBack, goneSince, versionsOf } from './agentVersions';

const settings = (words: string, more = {}) => ({ asset_name_prefix: 'inbox', steps: [{ id: 'answer', op: 'llm_call', system_prompt: words }], ...more });
const run = (at: number, version?: string, ok = true): AgentRun => ({ run_id: `r${at}`, at, ok, version, cost: 0.1, seconds: 1, tokens: 1, cost_known: true, steps: {} });
const kept = (over: Partial<AgentVersions> = {}): AgentVersions => ({
  versions: [{ id: 'b', at: 200, note: 'Shorter', settings: settings('Two.'), version: 'v2' }, { id: 'a', at: 100, note: '', settings: settings('One.'), version: 'v1' }],
  more: false, now: { at: 190, settings: settings('Two.'), version: 'v2' }, kept: true, can_keep: true, not_by_itself: null, known: [], ...over,
});
const shape = (k: AgentVersions | undefined, runs: AgentRun[]) => versionsOf(k, runs).map((v) => [v.id, v.at, v.runs.map((r) => r.at)]);

describe('the versions of an agent', () => {
  it('puts each run with the version it says it went by', () => {
    expect(shape(kept(), [run(300, 'v2'), run(195, 'v2'), run(150, 'v1')])).toEqual([['b', 190, [300, 195]], ['a', 100, [150]]]);
    const [now, before] = versionsOf(kept(), []);
    expect([now.now, now.changes, before.now, before.changes]).toEqual([true, ['Answer: 1 line of the instructions'], false, null]);
  });
  it('lists what was never kept: now, and what only its runs tell', () => {
    const k = kept({ kept: false, now: { at: 400, settings: settings('Four.'), version: 'v4' } });
    const found = versionsOf(k, [run(450, 'v4'), run(320, 'v3'), run(310, 'v3'), run(250, 'v2')]);
    expect(found.map((v) => [v.id, v.at, !!v.settings])).toEqual([['now', 400, true], ['run v3', 310, false], ['b', 200, true], ['a', 100, true]]);
  });
  it('the same words twice, with other settings: the last one before the run', () => {
    const k = kept({ kept: false, now: { at: 400, settings: settings('Two.', { policy: { a: 1 } }), version: 'v2' } });
    expect(shape(k, [run(450, 'v2'), run(300, 'v2')])).toEqual([['now', 400, [450]], ['b', 200, [300]], ['a', 100, []]]);
    expect(versionsOf(k, [])[0].changes).toEqual(['The whole agent: what it may spend and do']);
  });
  it('a failed run counts where there is no doubt which one it was', () => {
    const failed = (at: number) => run(at, undefined, false);
    expect(shape(kept(), [failed(300), run(250, 'v2'), failed(180), run(150, 'v1'), failed(140), run(130, 'v1')])).toEqual([['b', 190, [300, 250]], ['a', 100, [150, 140, 130]]]);
  });
  it('a run of the one before, just after a change, is not put with the new one', () => {
    expect(shape(kept({ versions: [], kept: false }), [run(195, 'v1')])).toEqual([['now', 190, []], ['run v1', 195, [195]]]);
  });
  it('knows from the runs alone, as on Dagster+, the last one to run first', () => {
    expect(shape(undefined, [run(30, 'x'), run(20, 'y'), run(10, 'x', false)])).toEqual([['run x', 10, [30, 10]], ['run y', 20, [20]]]);
  });
});

it('says what else is different, whatever order it is written in', () => {
  const server = (name: string) => ({ asset_name_prefix: 'a', steps: [{ id: 's', op: 'tool_use_loop', mcp_servers: [{ server_resource_key: name }] }] });
  expect(differences(server('docs'), server('web'))).toEqual(['S: other settings']);
  expect(differences({ steps: [], policy: { a: 1, b: 2 }, asset_name_prefix: 'x' }, { asset_name_prefix: 'y', policy: { b: 2, a: 1 }, steps: [] })).toEqual([]);
  expect(differences({ steps: [], source: { kind: 'url' }, retry_policy_max_retries: 2, kinds: [] }, { steps: [] })).toEqual(['The whole agent: what goes in, how often it is tried again, other settings']);
});

it('goes back to all of it but the name', () => {
  expect(goingBack(settings('One.', { source: {} }), { ...settings('Two.', { policy: {} }), asset_name_prefix: 'post' })).toEqual({ attributes: { steps: settings('One.').steps, source: {} }, remove: ['policy'] });
});

it('names what is gone from the project, and not what the agent still uses', () => {
  const uses = (...keys: string[]) => ({ llm_resource_key: 'my_ai', source: { upstream_asset_key: 'orders' }, steps: [{ mcp_servers: keys.map((server_resource_key) => ({ server_resource_key })) }] });
  expect(goneSince(uses('team_slack', 'docs_lookup'), { llm_resource_key: 'my_ai', steps: [] }, ['docs_lookup'], [])).toEqual(['Orders', 'Team slack']);
  const tool: any = { id: 't', component_type: 'x.KnowledgeSearchServerComponent', attributes: { mcp_server_resource_key: 'docs_lookup', description: 'Lets agents look things up in shop_docs.' } };
  expect(goneSince(uses('docs_lookup'), uses(), ['docs_lookup'], [tool])).toEqual(['Shop docs']);
});
