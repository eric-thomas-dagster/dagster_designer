import { describe, expect, it } from 'vitest';
import { sensorFor, eventFrom } from './agentTriggers';
import { outputName, postedStep, sendsOf, teamsChannelFrom, teamsLink } from './agentSends';
import { listenerOf, openSlack, ownSettings, planSlack, REPLIES_LIBRARY, replyWith, settleReply, slackLibrary, slackPieces, slackProblem, touchesSlack, usesSlack, withoutOutputs } from './agentSlack';

const TEAM = '0a1b2c3d-1111-2222-3333-444455556666', CHANNEL = '19:abc_def@thread.tacv2';
const comp = (cls: string, { name, ...attributes }: any) => ({ id: name, component_type: `dagster_community_components.${cls}Component`, attributes });
const base = { asset_name_prefix: 'morning', source: { kind: 'literal', text: 'x' }, steps: [{ id: 'look', op: 'llm_call' }, { id: 'report', op: 'llm_call' }], outputs: { assets: ['report'] } };
const email = { connection: 'mail', sender: 'me@example.com', to: 'team@example.com' };
const app = { connection: 'chat', app: true, team: TEAM, channel: CHANNEL };
const CLS = { teams_reply: 'TeamsReply', msteams_message_send: 'MSTeamsMessageSend' } as Record<string, string>;
const saved = (view: any) => {
  const p = planSlack([], view);
  return [comp('AgenticPipeline', { name: 'morning', ...p.agent }), ...(p.reply ? [comp('SlackReply', p.reply)] : []), ...(p.sends.table ? [comp('AgentResultToDataFrame', p.sends.table)] : []),
    ...(p.sends.teamsPost ? [comp(CLS[p.sends.teamsType], p.sends.teamsPost)] : []), ...(p.sends.email ? [comp('SmtpSendAsset', p.sends.email)] : [])];
};

describe('where the answer goes', () => {
  it.each([
    ['email', { email }], ['a Teams webhook', { teams: { connection: 'chat' } }], ['a Teams channel', { teams: app }], ['all of it', { teams: app, email }], ['a webhook and email', { teams: { connection: 'chat' }, email }],
  ])('%s comes back on screen the way it was saved', (_, to) => {
    const project = saved({ ...base, sends: { step: 'report', ...to } });
    const agent = project[0].attributes;
    expect(agent).not.toHaveProperty('sends');
    const view = openSlack(project, agent);
    expect(view.sends).toEqual({ step: 'report', ...to });
    expect(slackProblem(view)).toBeNull();
    // Saving it again changes nothing.
    const again = planSlack(project, view, slackPieces(project, agent)).sends, first = planSlack([], { ...base, sends: { step: 'report', ...to } }).sends;
    expect(again).toEqual(first);
  });

  it('runs together with the agent, by name', () => {
    expect(planSlack([], { ...base, slack_reply: { step: 'report', connection: 's', channel: '#x' }, sends: { step: 'report', teams: app, email } }).runs)
      .toEqual(['morning_report', 'morning_slack_reply', 'morning_message', 'morning_teams', 'morning_email']);
  });

  it('is taken away with the table it sent, but not one of somebody else', () => {
    const project = [...saved({ ...base, sends: { step: 'report', email } }), comp('AgentResultToDataFrame', { name: 'mine', asset_name: 'mine', upstream_asset_key: 'morning_report' })];
    const agent = project[0].attributes, had = slackPieces(project, agent);
    expect([had.sends?.table?.id, had.sends?.email?.id]).toEqual(['morning_message', 'morning_email']);
    const none = withoutOutputs(openSlack(project, agent));
    expect(openSlack(project, none)).toBe(none);
    expect(planSlack(project, none, had).sends).toMatchObject({ table: null, email: null, teamsPost: null });
    expect(touchesSlack(project, none, agent)).toBe(true);
    expect(usesSlack(none)).toBe(false);
    expect(ownSettings(none)).toEqual(agent);
  });

  it('follows its step, and keeps Slack on the same one', () => {
    const view = replyWith({ ...base, slack_reply: { step: 'report', connection: 's' }, sends: { step: 'report', email } }, 'look');
    expect([view.slack_reply.step, sendsOf(view)!.step, view.outputs.assets]).toEqual(['look', 'look', ['look', 'report']]);
    const only = { ...base, sends: { step: 'report', email } };
    const renamed = settleReply({ ...only, steps: [base.steps[0], { id: 'summary', op: 'llm_call' }], outputs: { assets: ['summary'] } }, only);
    expect(postedStep(renamed)).toBe('summary');
    expect(renamed).not.toHaveProperty('slack_reply');
  });

  it('says what is missing', () => {
    const says = (sends: any) => slackProblem({ ...base, sends: { step: 'report', ...sends } });
    expect(says({})).toMatch(/where the answer goes/);
    expect(says({ teams: {} })).toMatch(/Teams connection/);
    expect(says({ teams: { connection: 'chat', app: true } })).toMatch(/link of the Teams channel/);
    expect(says({ email: { ...email, to: '' } })).toMatch(/who the email goes to/);
    expect(says({ email: { ...email, sender: 'me' } })).toMatch(/comes from/);
  });

  it('needs the newer library only for what that adds', () => {
    const needs = (to: any) => slackLibrary({ ...base, sends: { step: 'report', ...to } });
    expect([needs({ teams: app }), needs({ email: { ...email, login: true } })]).toEqual([REPLIES_LIBRARY, REPLIES_LIBRARY]);
    expect(needs({ teams: { connection: 'chat' } })).not.toBe(REPLIES_LIBRARY);
  });

  it('is named by where it goes', () => {
    expect(outputName({ slack_reply: { step: 'a' } }, true)).toBe('Reply in Slack');
    expect(outputName({ slack_reply: { step: 'a' }, sends: { step: 'a', teams: app, email } }, false)).toBe('Send to Slack, Teams and email');
    expect(outputName({ sends: { step: 'a' } }, false)).toBe('Send the answer');
  });
});

describe('Teams', () => {
  it('reads both IDs from the link of a channel', () => {
    const link = `https://teams.microsoft.com/l/channel/19%3Aabc_def%40thread.tacv2/General?groupId=${TEAM}&tenantId=9`;
    expect(teamsChannelFrom(link)).toEqual({ team: TEAM, channel: CHANNEL });
    expect(teamsChannelFrom(teamsLink({ team: TEAM, channel: CHANNEL }))).toEqual({ team: TEAM, channel: CHANNEL });
    expect([teamsChannelFrom('https://teams.microsoft.com/l/team/x?groupId=1'), teamsChannelFrom('hello'), teamsChannelFrom(`https://x/channel/%E0%A4%A/?groupId=${TEAM}`)]).toEqual([null, null, null]);
  });

  it('gives every piece of an agent a name of its own', () => {
    for (const event of ['teams', 'failed_run']) {
      const p = planSlack([], { ...base, source: { kind: 'event', event, settings: {} }, slack_reply: event !== 'teams' && { step: 'report' }, sends: { step: 'report', teams: { connection: 'chat' }, email } });
      const names = [p.agent.asset_name_prefix, ...[p.tools, p.reply, p.sensor, p.trigger, p.teamsReply, p.sends.table, p.sends.teamsPost, p.sends.email].flatMap((s) => s?.name ?? [])];
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it('keeps whether it answers replies under its own messages', () => {
    const settings = { resource_key: 'chat', teams_team_id: TEAM, teams_channel_id: CHANNEL, follow_up_own_messages: true };
    const sensor = sensorFor({ kind: 'event', event: 'teams', settings }, 'x', ['a']);
    expect(sensor.follow_up_own_messages).toBe(true);
    expect(eventFrom('teams_agent_request_sensor', sensor)!.settings).toEqual(settings);
    expect(slackLibrary({ source: { kind: 'event', event: 'teams', settings } })).toBe(REPLIES_LIBRARY);
    expect(listenerOf([comp('TeamsAgentRequestSensor', sensor)], CHANNEL)?.id).toBe('x');
  });
});
