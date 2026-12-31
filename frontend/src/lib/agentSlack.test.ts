import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectsApi } from '../services/api';
import * as adding from './addStep';
import { readsFrom, renameFlowStep, removeFlowStep, stepsOf } from './agentFlow';
import { channelsFrom, followsOwn, listenerOf, openSlack, planSlack, REPLIES_LIBRARY, replyWith, saveAgentWithSlack, settleReply, slackLibrary, slackPieces, slackProblem, touchesSlack, withoutReply } from './agentSlack';

const P = 'dagster_community_components.';
const comp = (cls: string, { name, ...attributes }: any) => ({ id: name, component_type: `${P}${cls}Component`, attributes });
const agent = {
  asset_name_prefix: 'helper',
  source: { kind: 'slack', connection: 'company_slack', channels: ['C0123ABCD'], listens: 'mention' },
  steps: [{ id: 'topic', op: 'classify', labels: ['a', 'b'] }, { id: 'answer', op: 'synthesize', sources: ['source', 'topic'] }],
  outputs: { assets: ['answer'] }, slack_reply: { step: 'answer' },
};
/** The project after saving it. */
const saved = (view: any = agent) => {
  const plan = planSlack([], view);
  return [comp('AgenticPipeline', { name: 'helper', ...plan.agent }), ...(plan.tools ? [comp('SlackChatTools', plan.tools)] : []),
    ...(plan.reply ? [comp('SlackReply', plan.reply)] : []), ...(plan.sensor ? [comp('SlackAgentRequestSensor', plan.sensor)] : [])];
};

describe('an agent that starts from Slack', () => {
  it('reads the message in its first step, which everything that read what goes in reads instead', () => {
    const { agent: a, tools } = planSlack([], agent);
    expect(a.slack_reply).toBeUndefined();
    expect(a.source.kind).toBe('literal');
    expect(a.steps[0]).toMatchObject({ id: 'slack_message', op: 'mcp_call', mcp_tool_name: 'get_thread', server: { server_resource_key: tools!.mcp_server_resource_key } });
    expect(stepsOf(a).slice(1).map(readsFrom)).toEqual([['slack_message'], ['slack_message', 'topic']]);
  });

  it('is started by the sensor and answered by the reply, both by name', () => {
    const { reply, sensor } = planSlack([], agent);
    expect(reply).toMatchObject({ asset_name: 'helper_slack_reply', upstream_asset_key: 'helper_answer', resource_key: 'company_slack' });
    expect(sensor).toMatchObject({ slack_channel_ids: ['C0123ABCD'], trigger_mode: 'mention', asset_selection: ['helper_answer', 'helper_slack_reply'], default_status: 'RUNNING' });
  });

  it('comes back on screen the way it was set up', () => {
    const project = saved();
    const view = openSlack(project, project[0].attributes);
    expect(view.source).toEqual(agent.source);
    expect(view.slack_reply).toMatchObject({ step: 'answer', connection: 'company_slack' });
    expect(stepsOf(view).map(readsFrom)).toEqual([['source'], ['source', 'topic']]);
    // And saving that changes nothing.
    expect(planSlack(project, view, slackPieces(project, project[0].attributes)).agent).toEqual(planSlack([], { ...agent, steps: view.steps }).agent);
  });

  it('leaves other agents alone', () => {
    const other = { asset_name_prefix: 'help', source: { kind: 'literal', text: 'x' }, steps: [{ id: 'answer', op: 'llm_call' }], outputs: { assets: ['answer'] } };
    expect(openSlack(saved(), other)).toBe(other);
    expect(touchesSlack(saved(), other, other)).toBe(false);
  });

  it('keeps a reply that was taken away gone', () => {
    const project = saved();
    const view = withoutReply(openSlack(project, project[0].attributes));
    expect(openSlack(project, view).slack_reply).toBe(false);
    expect(planSlack(project, view, slackPieces(project, project[0].attributes)).reply).toBeNull();
  });
});

describe('replies under what it posted by itself', () => {
  const view = (replies: boolean) => ({ asset_name_prefix: 'helper', steps: [{ id: 'answer', op: 'tool_use_loop' }], outputs: { assets: ['answer'] }, source: { kind: 'slack', connection: 's', channels: ['C0123ABC'], listens: 'mention', replies }, slack_reply: { step: 'answer', connection: 's' } });
  const T = 'dagster_community_components.SlackAgentRequestSensorComponent';
  it('are followed for a day, and only when asked for', () => {
    expect(planSlack([], view(true)).sensor).toMatchObject({ follow_up_own_messages: true, follow_up_window_minutes: 1440, trigger_mode: 'mention' });
    expect(planSlack([], view(false)).sensor).not.toHaveProperty('follow_up_own_messages');
    expect(slackLibrary(view(true))).toBe(REPLIES_LIBRARY);
    expect(followsOwn(true, { follow_up_window_minutes: 5000 }).follow_up_window_minutes).toBe(5000);
    expect(followsOwn(false, { follow_up_window_minutes: 90 })).toEqual({});
  });
  it('come back on screen, and can be turned off again', () => {
    const { sensor, agent, tools, reply } = planSlack([], view(true));
    const saved = [{ id: 'x', component_type: T, attributes: sensor! }, { id: 't', component_type: 'a.SlackChatToolsComponent', attributes: tools! }, { id: 'r', component_type: 'a.SlackReplyComponent', attributes: reply! }];
    expect(openSlack(saved, agent).source).toMatchObject({ kind: 'slack', replies: true });
    expect(planSlack(saved, view(false), { sensor: saved[0] }).sensor).not.toHaveProperty('follow_up_own_messages');
  });
  it('go to whoever listens in that channel already', () => {
    const there = { id: 'l', component_type: T, attributes: { slack_channel_ids: ['C1', 'C2'] } }, old = { id: 'o', component_type: T, attributes: { slack_channel_id: 'C3' } };
    expect([listenerOf([there, old], 'C2')?.id, listenerOf([there, old], 'C3')?.id, listenerOf([there, old], 'C4')]).toEqual(['l', 'o', undefined]);
  });
});

describe('the reply', () => {
  it('posts to a channel when nothing in Slack started it', () => {
    const { reply, sensor, tools } = planSlack([], { ...agent, source: { kind: 'literal', text: 'x' }, slack_reply: { step: 'answer', connection: 's', channel: ' #reports ' } });
    expect(reply).toMatchObject({ channel: '#reports', resource_key: 's' });
    expect([sensor, tools]).toEqual([null, null]);
  });

  it('follows its step, and saves what it posts', () => {
    expect(replyWith(agent, 'topic').outputs.assets).toEqual(['topic', 'answer']);
    expect(settleReply(renameFlowStep(agent, 'answer', 'reply'), agent).slack_reply.step).toBe('reply');
    const gone = settleReply(removeFlowStep(agent, 'answer'), agent);
    expect([gone.slack_reply.step, gone.outputs.assets]).toEqual(['topic', ['topic']]);
    expect(settleReply({ ...agent, outputs: { assets: ['topic'] } }, agent).outputs.assets).toEqual(['topic', 'answer']);
  });

  it('says what is missing', () => {
    expect(slackProblem(agent)).toBeNull();
    expect(slackProblem({ ...agent, source: { kind: 'slack' } })).toContain('connection');
    expect(slackProblem({ ...agent, source: { ...agent.source, channels: [] } })).toContain('channel');
    expect(slackProblem({ ...agent, source: { ...agent.source, channels: ['#help'] } })).toContain("isn't a channel ID");
    expect(slackProblem({ ...agent, source: { kind: 'literal' }, slack_reply: { step: 'answer', connection: 's' } })).toContain('posts to');
  });

  it('takes the link Slack copies for a channel', () => {
    expect(channelsFrom('https://acme.slack.com/archives/C0123ABCD, C0456EFGH  C0123ABCD')).toEqual(['C0123ABCD', 'C0456EFGH']);
  });
});

describe('the charts and files it makes', () => {
  const maker = comp('ReportToolsServer', { name: 'charts_and_files', files_dir: '~/files', mcp_server_resource_key: 'charts_and_files' });
  const making = (steps: any[]) => ({ ...agent, steps });
  it('are posted with the answer, whichever step makes them', () => {
    const uses = [{ server_resource_key: 'charts_and_files' }];
    for (const step of [{ id: 'answer', op: 'tool_use_loop', mcp_servers: uses }, { id: 'answer', op: 'claude_code', mcp_servers: uses }, { id: 'answer', op: 'plan', executor: { mcp_servers: uses } }, { id: 'answer', op: 'route', specialists: [{ mcp_servers: uses }] }]) {
      expect(planSlack([maker], making([step])).reply?.report_files_dir, step.op).toBe('~/files');
    }
    const teams = { ...making([{ id: 'answer', op: 'tool_use_loop', mcp_servers: uses }]), slack_reply: false, source: { kind: 'event', event: 'teams', settings: { resource_key: 't', teams_team_id: 'a', teams_channel_id: 'b' } } };
    expect(planSlack([maker], teams).teamsReply?.report_files_dir).toBe('~/files');
    const sends = { ...teams, source: { kind: 'literal', text: 'Hi' }, sends: { step: 'answer', teams: { connection: 't', app: true, team: 'a', channel: 'b' } } };
    expect(planSlack([maker], sends).sends.teamsPost?.report_files_dir).toBe('~/files');
  });
  it('are not looked for any more once it can no longer make them, unless somebody pointed it elsewhere', () => {
    const plain = making([{ id: 'answer', op: 'llm_call' }]);
    expect(planSlack([maker], plain).reply).not.toHaveProperty('report_files_dir');
    const had = (report_files_dir: string) => ({ reply: comp('SlackReply', { name: 'r', report_files_dir }) });
    expect(planSlack([maker], plain, had('~/files')).reply).not.toHaveProperty('report_files_dir');
    expect(planSlack([maker], plain, had('/mine')).reply?.report_files_dir).toBe('/mine');
  });
});

describe('saving it', () => {
  const calls: string[] = [];
  let works = true;
  beforeEach(() => {
    calls.length = 0;
    works = true;
    vi.spyOn(adding, 'addStep').mockImplementation(async (_p, id, config, _e, o) => {
      calls.push(`${id}${o?.refresh === false ? '' : '!'}${id === 'slack_agent_request_sensor' ? ` ${config.asset_selection}` : ''}`);
      return o?.refresh !== false && !works ? { assets_regenerated: false, regenerate_error: 'no' } : { assets_regenerated: true };
    });
    vi.spyOn(projectsApi, 'deleteComponentInstance').mockImplementation(async (_p, id) => { calls.push(`-${id}`); return {} as any; });
  });
  afterEach(() => vi.restoreAllMocks());

  it('writes all of it, then loads the project once', async () => {
    await saveAgentWithSlack('p', [], 'helper', agent);
    expect(calls).toEqual(['slack_chat_tools', 'agentic_pipeline', 'slack_reply', 'slack_agent_request_sensor! helper_answer,helper_slack_reply']);
  });

  it('only saves the agent when nothing about Slack changed', async () => {
    const project = saved();
    await saveAgentWithSlack('p', project, 'helper', openSlack(project, project[0].attributes), project[0].attributes);
    expect(calls).toEqual(['agentic_pipeline!']);
  });

  it('changes the reply and the sensor along with the name of a result, before loading', async () => {
    const project = saved();
    const before = openSlack(project, project[0].attributes);
    await saveAgentWithSlack('p', project, 'helper', settleReply(renameFlowStep(before, 'answer', 'reply'), before), project[0].attributes);
    expect(calls).toEqual(['agentic_pipeline', 'slack_reply', 'slack_agent_request_sensor! helper_reply,helper_slack_reply']);
  });

  it('puts everything back when the agent cannot be saved', async () => {
    works = false;
    await expect(saveAgentWithSlack('p', [], 'helper', agent)).rejects.toThrow('no');
    expect(calls.slice(4)).toEqual(['-helper_slack_messages', '-helper_slack_reply', '-helper', '-helper_slack']);
    calls.length = 0;
    const project = saved();
    await expect(saveAgentWithSlack('p', project, 'helper', { asset_name_prefix: 'helper', source: { kind: 'literal', text: 'x' }, steps: agent.steps, outputs: agent.outputs, slack_reply: false }, project[0].attributes)).rejects.toThrow('no');
    expect(calls).toEqual(['-helper_slack', '-helper_slack_reply', '-helper_slack_messages', 'agentic_pipeline!', 'agentic_pipeline', 'slack_agent_request_sensor helper_answer,helper_slack_reply', 'slack_reply', 'slack_chat_tools']);
  });

  it('takes it all away when it no longer uses Slack', async () => {
    const project = saved();
    const view = { ...withoutReply(openSlack(project, project[0].attributes)), source: { kind: 'literal', text: 'x' } };
    await saveAgentWithSlack('p', project, 'helper', view, project[0].attributes);
    expect(calls).toEqual(['-helper_slack', '-helper_slack_reply', '-helper_slack_messages', 'agentic_pipeline!']);
  });
});
