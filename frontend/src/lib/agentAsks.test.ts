import { describe, expect, it, vi } from 'vitest';
import { asking, withAsks } from './agentAsks';
import { addFlowStep, readsFrom, removeFlowStep, stepsOf } from './agentFlow';
import { openSlack, planSlack, settleReply, slackLibrary, slackPieces, slackProblem, touchesSlack } from './agentSlack';

const comp = (cls: string, { name, ...attributes }: any) => ({ id: name, component_type: `dagster_community_components.${cls}Component`, attributes });
const slack: any = {
  asset_name_prefix: 'shop', source: { kind: 'slack', connection: 'team_slack', channels: ['C0123ABCD'], listens: 'mention' },
  steps: [{ id: 'note', op: 'llm_call', source: 'source', model: 'm', system_prompt: 'x' }], outputs: { assets: ['note'] }, slack_reply: { step: 'note' },
};
const teams: any = {
  ...slack, slack_reply: false,
  source: { kind: 'event', event: 'teams', settings: { resource_key: 'team_teams', teams_team_id: 'T', teams_channel_id: '19:x' } },
};
/** What the canvas does when a step is dropped at the end. */
const withApproval = (a: any) => { const next = addFlowStep(a, 'approve', stepsOf(a).length); return settleReply(next, a); };
const named = (a: any, people = ['U1']) => withAsks(a, asking(a)!.id, { people });
const project = (view: any) => {
  const p = planSlack([], view);
  return { p, components: [comp('AgenticPipeline', p.agent), ...(p.tools ? [comp(view === slack || view.source.kind === 'slack' ? 'SlackChatTools' : 'TeamsChatTools', p.tools)] : []), ...(p.reply ? [comp('SlackReply', p.reply)] : []),
    ...(p.teamsReply ? [comp('TeamsReply', p.teamsReply)] : []), ...(p.sensor ? [comp('SlackAgentRequestSensor', p.sensor)] : []), ...(p.trigger ? [comp('TeamsAgentRequestSensor', p.trigger)] : []),
    ...(p.gate ? [comp(view.source.kind === 'slack' ? 'SlackApprovalGate' : 'TeamsApprovalGate', p.gate)] : [])] };
};

describe('an approval at the end of an agent in a chat', () => {
  it('is asked in the conversation once the agent is done, and first wants to know who may say yes', () => {
    const view = withApproval(slack);
    expect(asking(view)).toMatchObject({ op: 'approve', source: 'note', asks: { people: [] } });
    expect(slackProblem(view)).toBe('Say who may approve the answer.');
    expect(slackProblem(named(view))).toBeNull();
    expect(slackLibrary(view)).toBe('0.10.342');
  });

  it('posts only after a yes: a message starts the agent and the question, never the reply', () => {
    const view = named(withApproval(slack)), { p } = project(view);
    expect(stepsOf(p.agent).map((s) => s.op)).toEqual(['mcp_call', 'llm_call']);
    expect(p.agent.outputs.assets).toEqual(['note']);
    expect(p.gate).toMatchObject({ target: 'run_request', upstream_asset_key: 'shop_note', slack_channel: 'C0123ABCD', resource_key: 'team_slack', approver_allowlist: ['U1'], run_request_on_reject: false, run_request_asset_selection: [p.reply!.asset_name] });
    expect(p.reply).toMatchObject({ upstream_asset_key: 'shop_note' });
    expect(p.sensor!.asset_selection).toEqual(['shop_note', `${p.gate!.asset_name}_posted`]);
  });

  it('works the same in Teams', () => {
    const view = named(withApproval(teams), ['a-b']), { p } = project(view);
    expect(p.gate).toMatchObject({ teams_team_id: 'T', teams_channel_id: '19:x', resource_key: 'team_teams', run_request_asset_selection: [p.teamsReply!.asset_name] });
    expect(p.teamsReply).toMatchObject({ upstream_asset_key: 'shop_note' });
    expect(p.trigger!.asset_selection).toEqual(['shop_note', `${p.gate!.asset_name}_posted`]);
  });

  it.each([['Slack', slack], ['Teams', teams]])('comes back on screen as it was, and saving that changes nothing (%s)', (_, start) => {
    const view = named(withApproval(start)), { p, components } = project(view);
    const again = openSlack(components, components[0].attributes);
    expect(asking(again)).toMatchObject({ id: asking(view)!.id, source: 'note', asks: { people: ['U1'] } });
    const second = planSlack(components, again, slackPieces(components, components[0].attributes));
    for (const piece of ['gate', 'reply', 'teamsReply', 'sensor', 'trigger'] as const) expect(second[piece]).toEqual(p[piece]);
    expect(stepsOf(second.agent)).toEqual(stepsOf(p.agent));
  });

  it('is taken out of the project with the approval, and the reply follows each message again', () => {
    const { components } = project(named(withApproval(slack)));
    const before = components[0].attributes, view = openSlack(components, before);
    const next = settleReply(removeFlowStep(view, asking(view)!.id), view), plan = planSlack(components, next, slackPieces(components, before));
    expect(touchesSlack(components, next, before)).toBe(true);
    expect(plan.gate).toBeNull();
    expect(plan.sensor!.asset_selection).toEqual(['shop_note', plan.reply!.asset_name]);
  });

  it('stops the agent there instead once a step comes after it, and that step answers', () => {
    const view = named(withApproval(slack)), next = settleReply(addFlowStep(view, 'llm_call', 2), view);
    expect(asking(next)).toBeUndefined();
    const last = stepsOf(next)[2];
    expect(readsFrom(last)).toEqual([stepsOf(next)[1].id]);
    expect(next.slack_reply.step).toBe(last.id);
    expect(planSlack([], next).gate).toBeNull();
  });

  it('leaves an approval alone that was there already, and agents that are asked nothing in a chat', () => {
    const old = { ...addFlowStep(slack, 'approve', 1) };
    expect(asking(settleReply({ ...old, description: 'x' }, old))).toBeUndefined();
    expect(asking(withApproval({ ...slack, source: { kind: 'literal', text: 'x' }, slack_reply: { step: 'note', connection: 'c', channel: 'C1234567' } }))).toBeUndefined();
    expect(asking(withApproval({ ...slack, source: { ...slack.source, channels: ['C0123ABCD', 'C0999ABCD'] } }))).toBeUndefined();
  });
});

it('is left out when the agent is tried or tested, which asks nobody', async () => {
  const { default: api, agentsApi } = await import('@/services/api');
  const post = vi.spyOn(api, 'post').mockResolvedValue({ data: { id: 'try-1' } });
  const view = named(withApproval(slack));
  await agentsApi.tryStart('p', view, 'Hello');
  await agentsApi.runTests('p', 'shop', view, undefined, false, {} as any);
  for (const [, body] of post.mock.calls as any[]) expect(stepsOf(body.attributes).map((s) => s.op)).toEqual(['llm_call']);
  expect(post).toHaveBeenCalledTimes(2);
});
