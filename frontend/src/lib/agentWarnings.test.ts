import { afterEach, beforeEach, expect, it, vi } from 'vitest';
// What the backend's test hands to the component library itself.
import written from '../../../backend/tests/fixtures/agent_warnings.json';
import { envVarsApi, projectsApi } from '../services/api';
import * as adding from './addStep';
import { cantWarn, describeWarnings, NOTHING_SET, planWarnings, saveWarnings, testsOf, warningPieces, warningsOf, warningsProblem, watchedOf, type Warnings } from './agentWarnings';

const P = 'dagster_community_components.';
const agent = { id: 'helper', component_type: `${P}AgenticPipelineComponent`, attributes: { asset_name_prefix: 'helper', outputs: { assets: ['read', 'answer', 'extra'] }, steps: [{ id: 'read', op: 'llm_call' }, { id: 'answer', op: 'llm_call' }, { id: 'extra', op: 'llm_call', when: { source: 'read' } }, { id: 'note', op: 'llm_call' }] } };
const tests = { id: 'helper_eval', component_type: `${P}AgentEvalComponent`, attributes: { asset_name: 'helper_eval', agent: 'agents/helper' } };
const slack = { id: 'team_slack', component_type: `${P}SlackResourceComponent`, attributes: { resource_key: 'team_slack', token_env_var: 'SLACK_TOKEN' } };
const teams = { id: 'team_teams', component_type: `${P}MSTeamsResourceComponent`, attributes: { resource_key: 'team_teams', webhook_url_env_var: 'TEAMS_LINK' } };
const signedIn = { id: 'teams_app', component_type: `${P}MSTeamsResourceComponent`, attributes: { resource_key: 'teams_app', tenant_id_env_var: 'TENANT' } };
const mail = { id: 'mail', component_type: `${P}SMTPResourceComponent`, attributes: { resource_key: 'mail', host: 'smtp.example.com', port: 465, username: 'me@example.com', password_env_var: 'MAIL_PASSWORD' } };
const connections = [slack, teams, signedIn, mail];
const project = [agent, tests, ...connections];
const inSlack: Warnings = { ...NOTHING_SET, slack: { connection: 'team_slack', channel: 'support' } };
const everything: Warnings = { runs: true, tests: true, cost: true, ratings: true, cron: '0 7 * * 1', slack: { connection: 'team_slack', channel: 'support' }, teams: { connection: 'team_teams' }, email: { connection: 'mail', to: 'a@example.com, b@example.com', from: 'me@example.com' } };
const plan = (w: Warnings, components: any[] = project) => planWarnings(components, agent, 'Helper', w, 'Europe/Paris');
const withPlan = (p: ReturnType<typeof plan>, components: any[] = project): any[] => [...components,
  { id: p.sensor.name, component_type: `${P}FailureAlertSensorComponent`, attributes: p.sensor }, ...(p.schedule ? [{ id: p.schedule.name, component_type: `${P}CronScheduleComponent`, attributes: p.schedule }] : []),
  ...(p.health ? [{ id: p.health.name, component_type: `${P}AgentHealthChecksComponent`, attributes: p.health }] : [])];

it('watches the one result that every run makes', () => {
  expect(watchedOf(agent.attributes)).toBe('helper_answer');
  expect(testsOf(project, agent)).toEqual({ asset: 'helper_eval', check: 'helper_eval:helper_eval_check' });
});

it('writes a sensor and a schedule of the library, and reads the same back from them', () => {
  expect([inSlack, everything].map((w) => ({ ...plan(w), connections }))).toEqual(written);
  for (const w of [inSlack, everything]) expect(warningsOf(withPlan(plan(w)), agent)).toEqual(w);
  expect(warningsOf(project, agent)).toBeNull();
  // Changed, they keep their names, and what somebody else set on them.
  const there = withPlan(plan(everything));
  const sensor = there.find((c) => c.id === 'helper_warnings');
  sensor.attributes = { ...sensor.attributes, ui_url: 'https://shop.example.com' };
  const next = plan({ ...inSlack, tests: true }, there);
  expect(next.sensor).toMatchObject({ name: 'helper_warnings', ui_url: 'https://shop.example.com' });
  expect(next.sensor).not.toHaveProperty('email');
  expect(next.schedule).toBeNull();
  expect(next.health).toBeNull();
});

it('leaves alone what goes out another way, and what also watches something else', () => {
  const own = { id: 'tell_me', component_type: `${P}FailureAlertSensorComponent`, attributes: { sensor_name: 'tell_me', assets: ['helper_answer'], slack: { webhook_url_env_var: 'A_LINK' } } };
  const now = warningsOf([...project, own], agent)!;
  expect(now.slack).toEqual({ connection: '', channel: '', kept: true });
  expect(warningsProblem(project, now)).toBeNull();
  expect(plan({ ...now, tests: true }, [...project, own]).sensor).toMatchObject({ name: 'tell_me', slack: { webhook_url_env_var: 'A_LINK' }, checks: ['helper_eval:helper_eval_check'] });
  own.attributes.assets.push('sales');
  expect(warningPieces([...project, own], agent).sensor).toBeUndefined();
});

it('says what is missing, and what is set', () => {
  expect(warningsProblem(project, NOTHING_SET)).toBe('Pick where to send it.');
  expect(warningsProblem(project, { ...inSlack, runs: false })).toBe('Pick what to be told about.');
  expect(warningsProblem(project, { ...NOTHING_SET, slack: { connection: 'team_slack', channel: '' } })).toBe('Pick a Slack channel.');
  expect(warningsProblem(project, { ...NOTHING_SET, teams: { connection: 'teams_app' } })).toMatch(/link to a channel/);
  expect(cantWarn(project, 'team_teams')).toBe(false);
  expect(warningsProblem(project, everything)).toBeNull();
  expect(describeWarnings(inSlack)).toBe('Tells you in Slack (#support) when a run fails.');
  expect(describeWarnings(everything)).toBe('Tells you in Slack (#support), in Microsoft Teams and by email to a@example.com and b@example.com when a run fails, its tests stop passing, it costs much more than usual or its answers get worse. Its tests run every Monday at 7:00 AM.');
});

const add = vi.spyOn(adding, 'addStep');
const remove = vi.spyOn(projectsApi, 'deleteComponentInstance');
const reload = vi.spyOn(projectsApi, 'regenerateAssets');
const setKeys = vi.spyOn(envVarsApi, 'update');
beforeEach(() => {
  add.mockResolvedValue({ assets_regenerated: true });
  remove.mockResolvedValue({} as any); reload.mockResolvedValue({} as any); setKeys.mockResolvedValue({ message: '' });
  vi.spyOn(envVarsApi, 'get').mockResolvedValue({ variables: [{ key: 'OTHER', value: '1', is_sensitive: true }] } as any);
});
afterEach(() => vi.clearAllMocks());

it('writes both and loads the project once, with the name to sign in with among its keys', async () => {
  await saveWarnings('shop', project, agent, plan(everything));
  expect(add.mock.calls.map((c) => [c[1], c[3], c[4]])).toEqual([['context_receipt_store', false, { refresh: false }], ['agent_health_checks', false, { refresh: false }], ['cron_schedule', false, { refresh: false }], ['failure_alert_sensor', false, { refresh: true }]]);
  expect(setKeys).toHaveBeenCalledWith('shop', [{ key: 'OTHER', value: '1', is_sensitive: true }, { key: 'HELPER_WARNINGS_USER', value: 'me@example.com', is_sensitive: false }]);
});

it('turned off, takes all of it away', async () => {
  await saveWarnings('shop', withPlan(plan(everything)), agent, null);
  expect(remove.mock.calls.map((c) => c[1])).toEqual(['helper_health', 'helper_tests_schedule', 'helper_warnings']);
  expect(reload).toHaveBeenCalledOnce();
});

it('puts everything back when the project does not load with it', async () => {
  for (let i = 0; i < 3; i++) add.mockResolvedValueOnce({ assets_regenerated: true });
  add.mockResolvedValueOnce({ assets_regenerated: false, regenerate_error: 'No' });
  await expect(saveWarnings('shop', project, agent, plan(everything))).rejects.toThrow('No');
  expect(remove.mock.calls.map((c) => c[1])).toEqual(['helper_warnings', 'helper_tests_schedule', 'helper_health']);
  expect(setKeys).toHaveBeenLastCalledWith('shop', [{ key: 'OTHER', value: '1', is_sensitive: true }]);
});

it('changes one of the two checks, keeps what was set on them, and leaves alone those somebody made', () => {
  const costOnly = { ...inSlack, cost: true };
  const there = withPlan(plan(everything));
  there.find((c) => c.id === 'helper_health').attributes.max_times_usual = 3;
  expect(plan(costOnly, there).health).toMatchObject({ name: 'helper_health', max_times_usual: 3, check_cost: true, check_ratings: false });
  expect(warningsOf(withPlan(plan(costOnly)), agent)).toEqual(costOnly);
  const own = { id: 'mine', component_type: `${P}AgentHealthChecksComponent`, attributes: { asset_key: 'helper_read' } };
  expect(plan(costOnly, [...project, own])).toMatchObject({ health: { name: 'mine', asset_key: 'helper_read', check_cost: true, check_ratings: true }, sensor: { checks: ['helper_read:usual_cost'] } });
});

it('leaves checks somebody made when the messages are turned off', async () => {
  const own = { id: 'mine', component_type: `${P}AgentHealthChecksComponent`, attributes: { asset_key: 'helper_read' } };
  await saveWarnings('shop', [...withPlan(plan(inSlack)), own], agent, null);
  expect(remove.mock.calls.map((c) => c[1])).toEqual(['helper_warnings']);
});

it('has a receipt store that is there say how agents are rated', async () => {
  const store = { id: 'receipts', component_type: `${P}ContextReceiptStoreComponent`, attributes: { resource_key: 'r', database_path: './r.sqlite3' } };
  await saveWarnings('shop', [...project, store], agent, plan({ ...inSlack, ratings: true }));
  expect(add.mock.calls[0].slice(1, 4)).toEqual(['context_receipt_store', { name: 'receipts', resource_key: 'r', database_path: './r.sqlite3', usage_sensor_enabled: true, usage_sensor_default_status: 'running' }, true]);
});
