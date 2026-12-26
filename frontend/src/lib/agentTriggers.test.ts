import { describe, expect, it } from 'vitest';
import { readsFrom, stepsOf } from './agentFlow';
import { openSlack, planSlack, slackLibrary, slackPieces, slackProblem, touchesSlack } from './agentSlack';
import { EVENTS, sensorFor } from './agentTriggers';

// As the library calls them.
const CLASSES: Record<string, string> = {
  agentic_pipeline: 'AgenticPipeline', teams_chat_tools: 'TeamsChatTools', teams_reply: 'TeamsReply', teams_agent_request_sensor: 'TeamsAgentRequestSensor', email_inbox_sensor: 'EmailInboxSensor',
  failed_run_agent_sensor: 'FailedRunAgentSensor', github_pull_request_agent_sensor: 'GithubPullRequestAgentSensor', jira_issue_sensor: 'JiraIssueSensor', zendesk_ticket_sensor: 'ZendeskTicketSensor',
  kafka_monitor: 'KafkaMonitorSensor', sqs_monitor: 'SQSMonitorSensor', pubsub_monitor: 'PubSubMonitorSensor', rabbitmq_monitor: 'RabbitMQMonitorSensor', servicebus_monitor: 'ServiceBusMonitorSensor',
};
const steps = [{ id: 'look', op: 'llm_call', source: 'source' }, { id: 'answer', op: 'synthesize', sources: ['source', 'look'] }];
const agent = (event: string, settings: any, more: any = {}) => ({ asset_name_prefix: 'helper', source: { kind: 'event', event, settings, ...more }, steps, outputs: { assets: ['answer'] } });
const comp = (id: string, s: any) => ({ id: s.name, component_type: `dagster_community_components.${CLASSES[id]}Component`, attributes: Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'name')) as any });
const saved = (view: any) => {
  const p = planSlack([], view);
  return [comp('agentic_pipeline', { name: 'helper', ...p.agent }), ...(p.tools ? [comp('teams_chat_tools', p.tools)] : []), ...(p.teamsReply ? [comp('teams_reply', p.teamsReply)] : []),
    ...(p.trigger ? [comp(EVENTS[view.source.event].component, p.trigger)] : [])];
};
const filled: Record<string, any> = { github: { repo: 'acme/app' }, jira: { jql: 'project = OPS' }, kafka: { topic: 'orders' }, sqs: { queue_url: 'https://sqs' }, pubsub: { project: 'p', subscription: 's' }, rabbitmq: { queue_name: 'q' }, servicebus: { queue_name: 'q' }, teams: { teams_team_id: 't', teams_channel_id: 'c' } };

describe('what starts an agent', () => {
  it.each(Object.keys(EVENTS))('%s: comes back on screen as it was set up, and saving that again changes nothing', (event) => {
    const view = agent(event, { ...(EVENTS[event].connection ? { resource_key: 'mine' } : {}), ...filled[event] });
    expect(slackProblem(view)).toBeNull();
    const project = saved(view);
    const back = openSlack(project, project[0].attributes);
    expect(back.source).toMatchObject(view.source);
    expect(stepsOf(back).map(readsFrom)).toEqual([['source'], ['source', 'look']]);
    const again = planSlack(project, back, slackPieces(project, project[0].attributes));
    expect(saved(view)[project.length - 1].attributes).toEqual(comp(EVENTS[event].component, again.trigger).attributes);
    expect(touchesSlack(project, back, project[0].attributes)).toBe(true);
  });

  it('hands what happened to the steps, and runs only what is saved', () => {
    const { agent: a, trigger, tools } = planSlack([], agent('zendesk', { resource_key: 'z', statuses: [] }));
    expect(a.source).toEqual({ kind: 'literal', text: '{input}' });
    expect(tools).toBeNull();
    expect(trigger).toMatchObject({ name: 'helper_zendesk', asset_keys: ['helper_answer'], per_event_runs: true, event_payload_target: ['tag'] });
    expect(trigger).not.toHaveProperty('statuses');
  });

  it('Teams reads the conversation first, and answers in it', () => {
    const p = planSlack([], agent('teams', { resource_key: 'ms', ...filled.teams }, { answer: 'look' }));
    expect(p.agent.steps[0]).toMatchObject({ id: 'teams_message', mcp_tool_name: 'get_thread' });
    expect(p.teamsReply).toMatchObject({ upstream_asset_key: 'helper_look', resource_key: 'ms' });
    expect(p.agent.outputs.assets).toEqual(['answer', 'look']);
    expect(p.trigger!.asset_selection).toEqual(['helper_answer', 'helper_look', 'helper_teams_reply']);
  });

  it('is asked for when nothing starts it', () => {
    const view = { ...agent('email', {}), source: { kind: 'asked' } };
    const project = saved(view);
    expect(project).toHaveLength(1);
    expect(openSlack(project, project[0].attributes).source).toEqual({ kind: 'asked' });
  });

  it('leaves a sensor alone that starts other things too', () => {
    const project = saved(agent('jira', { resource_key: 'j', jql: 'x' }));
    project[1].attributes.asset_keys.push('something_else');
    expect(slackPieces(project, project[0].attributes).trigger).toBeUndefined();
  });

  it('says what is missing, and which library it takes', () => {
    expect(slackProblem(agent('github', {}))).toContain('GitHub connection');
    expect(slackProblem(agent('github', { resource_key: 'g' }))).toContain('Repository');
    expect(slackProblem(agent('failed_run', {}))).toBeNull();
    expect(slackLibrary(agent('kafka', {}))).toBe(EVENTS.kafka.since);
    expect(slackLibrary({ ...agent('jira', {}), slack_reply: { step: 'answer' } })).toBe('0.10.293');
  });
});

it('starts for every pull request, not only those on agent/ branches', () => {
  expect(sensorFor({ kind: 'event', event: 'github', settings: { repo: 'a/b' } }, 's', ['x']).branch_prefix).toBe('');
});
