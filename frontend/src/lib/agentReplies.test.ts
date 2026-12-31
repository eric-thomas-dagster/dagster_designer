import { beforeEach, describe, expect, it, vi } from 'vitest';
import { answererFor, placesOf, readingTools, replyChanges, saveReplies } from './agentReplies';
import { openSlack, REPLIES_LIBRARY, slackLibrary, slackProblem } from './agentSlack';

const { addStep } = vi.hoisted(() => ({ addStep: vi.fn(async (_p: string, _type: string, _settings: any, _edit?: boolean): Promise<any> => ({ assets_regenerated: true })) }));
vi.mock('./addStep', () => ({ addStep }));
beforeEach(() => addStep.mockClear());

const comp = (type: string, attributes: any, id = attributes.name ?? type) => ({ id, component_type: `dagster_community_components.${type}Component`, attributes });
const MODEL = { connection: '', provider: 'openai', model: 'gpt-x', apiKeyEnvVar: 'OPENAI_API_KEY' };
const agent = { asset_name_prefix: 'news', source: { kind: 'literal', text: 'x' }, outputs: { assets: ['digest'] },
  steps: [{ id: 'digest', op: 'tool_use_loop', model: 'anthropic/claude-x', api_key_env_var: 'ANTHROPIC_API_KEY', mcp_servers: [{ server_resource_key: 'docs_lookup' }, { server_resource_key: 'crm' }] }] };
const view: any = { ...agent, slack_reply: { step: 'digest', connection: 'chat', channel: 'C0123ABC', answers: true } };
const tools = [comp('KnowledgeSearchServer', { name: 'docs_lookup', mcp_server_resource_key: 'docs_lookup' }), comp('OpenapiToolServer', { name: 'crm', mcp_server_resource_key: 'crm' })];
const reply = comp('SlackReply', { name: 'r', asset_name: 'r', upstream_asset_key: 'news_digest', resource_key: 'chat', channel: 'C0123ABC' });
const listens = (own: boolean) => comp('SlackAgentRequestSensor', { name: 'ear', slack_channel_ids: ['C0123ABC'], resource_key: 'chat', ...(own ? { follow_up_own_messages: true, follow_up_window_minutes: 1440 } : {}) });
const TEAMS = { connection: 't', app: true, team: 'T', channel: '19:x', answers: true };

describe('answering replies', () => {
  it('is on for an agent when its channel is listened to, and needs the channel itself', () => {
    expect(openSlack([reply, listens(true)], agent).slack_reply).toMatchObject({ channel: 'C0123ABC', answers: true });
    expect(openSlack([reply, listens(false)], agent).slack_reply.answers).toBeUndefined();
    const post = comp('TeamsReply', { name: 'p', upstream_asset_key: 'news_digest', resource_key: 't', team_id: 'T', channel_id: '19:x' });
    const ear = comp('TeamsAgentRequestSensor', { teams_channel_id: '19:x', follow_up_own_messages: true });
    expect(openSlack([post, ear], agent).sends.teams.answers).toBe(true);
    expect(openSlack([post], agent).sends.teams.answers).toBeUndefined();
    expect(slackProblem({ ...view, slack_reply: { ...view.slack_reply, channel: '#general' } })).toMatch(/pick the channel from the list/);
    expect([slackLibrary(view), slackLibrary({ ...view, slack_reply: { ...view.slack_reply, answers: false } }) === REPLIES_LIBRARY]).toEqual([REPLIES_LIBRARY, false]);
  });

  it('only changes what has to change', () => {
    const off = { ...view, slack_reply: { ...view.slack_reply, answers: undefined } };
    expect(replyChanges([reply, listens(true)], view)).toEqual([]);
    expect(replyChanges([reply, listens(false)], view)).toMatchObject([{ on: true, listener: { id: 'ear' } }]);
    expect(replyChanges([reply], view)).toMatchObject([{ on: true, listener: undefined }]);
    expect(replyChanges([reply, listens(true)], off, agent)).toMatchObject([{ on: false }]);
    // A new agent, or one that posted elsewhere, leaves a channel that is answered already as it is.
    expect(replyChanges([listens(true)], off)).toEqual([]);
    expect(replyChanges([listens(true)], off, agent)).toEqual([]);
    expect(placesOf({ ...view, source: { kind: 'slack' }, sends: { step: 'digest', teams: TEAMS } }).map((p) => p.app)).toEqual(['Teams']);
  });

  it('brings along only what reads', () => {
    expect(readingTools(tools, view)).toEqual(['docs_lookup']);
    expect(readingTools([comp('GithubPrTools', { mcp_server_resource_key: 'crm' })], view)).toEqual(['runs_lookup']);
    const helper = answererFor(tools, view, placesOf(view)[0], MODEL);
    expect(helper.steps).toHaveLength(1);
    expect(helper.steps[0]).toMatchObject({ op: 'tool_use_loop', model: 'anthropic/claude-x', api_key_env_var: 'ANTHROPIC_API_KEY', mcp_servers: [{ server_resource_key: 'docs_lookup' }] });
    expect(helper).toMatchObject({ source: { kind: 'slack', channels: ['C0123ABC'], replies: true }, slack_reply: { step: 'answer', connection: 'chat' } });
  });

  it('works without anything to look in, and for whoever does the work', () => {
    const plain = answererFor([], { ...view, steps: [{ id: 'digest', op: 'llm_call', model: 'openai/x' }] }, placesOf(view)[0], MODEL);
    expect(plain.steps[0]).toMatchObject({ op: 'llm_call', model: 'openai/x' });
    expect(plain.steps[0].system_prompt).not.toMatch(/look up/i);
    const claude = answererFor(tools, { ...view, steps: [{ id: 'digest', op: 'claude_code', model: 'claude-haiku-4-5', claude_account_folder: '~/x', repository: 'a/b' }] }, placesOf(view)[0], MODEL);
    expect(claude.steps[0]).toMatchObject({ op: 'claude_code', model: 'claude-haiku-4-5', claude_account_folder: '~/x' });
    expect(claude.steps[0]).not.toHaveProperty('repository');
  });

  it('adds one agent for a channel nobody listens in, and otherwise asks the one that does', async () => {
    const project = (components: any[]) => async () => ({ id: 'p', components, graph: { nodes: [] } } as any);
    await saveReplies(project(tools), replyChanges(tools, view), view, MODEL);
    const saved = Object.fromEntries(addStep.mock.calls.map(([, type, settings]) => [type, settings]));
    expect(saved.agentic_pipeline.asset_name_prefix).toBe('slack_helper');
    expect(saved.slack_agent_request_sensor).toMatchObject({ slack_channel_ids: ['C0123ABC'], follow_up_own_messages: true, asset_selection: ['slack_helper_answer', 'slack_helper_slack_reply'] });
    addStep.mockClear();
    await saveReplies(project([listens(false)]), replyChanges([listens(false)], view), view, MODEL);
    expect(addStep.mock.calls.map(([, type, s, edit]) => [type, s.name, s.follow_up_own_messages, s.follow_up_window_minutes, edit])).toEqual([['slack_agent_request_sensor', 'ear', true, 1440, true]]);
    addStep.mockClear();
    await saveReplies(project([listens(true)]), [{ place: placesOf(view)[0], listener: listens(true), on: false }], view, MODEL);
    expect(addStep.mock.calls[0][2]).not.toHaveProperty('follow_up_own_messages');
  });

  it('does the same in Teams', async () => {
    const teams = { ...agent, sends: { step: 'digest', teams: TEAMS } };
    await saveReplies(async () => ({ id: 'p', components: tools, graph: { nodes: [] } } as any), replyChanges(tools, teams), teams, MODEL);
    const saved = Object.fromEntries(addStep.mock.calls.map(([, type, settings]) => [type, settings]));
    expect(saved.teams_agent_request_sensor).toMatchObject({ teams_team_id: 'T', teams_channel_id: '19:x', follow_up_own_messages: true });
    expect(saved.agentic_pipeline.steps.map((s: any) => s.id)).toEqual(['teams_message', 'answer']);
  });
});
