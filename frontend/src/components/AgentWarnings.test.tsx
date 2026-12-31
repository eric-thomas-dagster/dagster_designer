// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as lookups from '@/lib/agentLookups';
import * as warnings from '@/lib/agentWarnings';
import * as restart from '@/lib/restartForKeys';
import { AgentWarnings, DeployedWarnings } from './AgentWarnings';

vi.mock('./ConnectionField', () => ({ ConnectionField: ({ value, wanted, onChange }: any) => <input aria-label={wanted[0]} value={value} onChange={(e) => onChange(e.target.value)} /> }));
vi.mock('./LookupPicker', () => ({ LookupPicker: ({ label, value, onChange }: any) => <input aria-label={label} value={value[0] ?? ''} onChange={(e) => onChange([e.target.value])} /> }));

const P = 'dagster_community_components.';
const agent: any = { id: 'helper', component_type: `${P}AgenticPipelineComponent`, attributes: { asset_name_prefix: 'helper', steps: [{ id: 'answer', op: 'llm_call' }] } };
const slack: any = { id: 'team_slack', component_type: `${P}SlackResourceComponent`, attributes: { resource_key: 'team_slack', token_env_var: 'SLACK_TOKEN' } };
const tests: any = { id: 'helper_eval', component_type: `${P}AgentEvalComponent`, attributes: { asset_name: 'helper_eval', agent: 'helper' } };
const sensor: any = { id: 'helper_warnings', component_type: `${P}FailureAlertSensorComponent`, attributes: { sensor_name: 'helper_warnings', assets: ['helper_answer'], slack_resource_key: 'team_slack', slack: { channel: 'support' } } };
const save = vi.spyOn(warnings, 'saveWarnings');
const again = vi.spyOn(restart, 'restartForKeys');
beforeEach(() => { save.mockResolvedValue(); again.mockResolvedValue(true); vi.spyOn(lookups, 'libraryProblem').mockResolvedValue(null); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });
const show = (components: any[], who: any = agent) => {
  const onChanged = vi.fn().mockResolvedValue(undefined);
  render(<QueryClientProvider client={new QueryClient()}><AgentWarnings projectId="shop" components={components} agent={who} name="Helper" onChanged={onChanged} /></QueryClientProvider>);
  return onChanged;
};

it('is one line and one button until it is set up, which takes a channel', async () => {
  const onChanged = show([agent, slack, tests]);
  screen.getByText('Nobody gets a message when this agent goes wrong.');
  expect(screen.getAllByRole('button').length).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Set it up' }));
  expect((screen.getByLabelText('A run fails') as HTMLInputElement).checked).toBe(true);
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByLabelText('Slack'));
  expect((screen.getByLabelText('SlackResource') as HTMLInputElement).value).toBe('team_slack');
  fireEvent.change(screen.getByLabelText('Channel'), { target: { value: 'support' } });
  fireEvent.click(screen.getByLabelText('Its tests stop passing'));
  expect((screen.getByLabelText('Run its tests') as HTMLSelectElement).value).toBe('');
  fireEvent.change(screen.getByLabelText('Run its tests'), { target: { value: 'daily' } });
  screen.getByText(/Every time costs money/);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  const plan = save.mock.calls[0][3]!;
  expect(plan.sensor).toMatchObject({ assets: ['helper_answer'], checks: ['helper_eval:helper_eval_check'], slack_resource_key: 'team_slack', slack: { channel: 'support' } });
  expect(plan.schedule).toMatchObject({ asset_keys: ['helper_eval'], cron_expression: '0 7 * * *' });
  await waitFor(() => expect(again).toHaveBeenCalledWith('shop'));
});

it('adds checks on the agent for its cost and its ratings, which take a newer library', async () => {
  show([agent, slack, sensor]);
  fireEvent.click(screen.getByRole('button', { name: 'Change' }));
  fireEvent.click(screen.getByLabelText('It costs much more than usual'));
  fireEvent.click(screen.getByLabelText('Its answers get worse'));
  screen.getByText(/you also see them in Dagster/);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(lookups.libraryProblem).toHaveBeenCalledWith('shop', warnings.HEALTH_LIBRARY);
  expect(save.mock.calls[0][3]).toMatchObject({ health: { asset_key: 'helper_answer', check_cost: true, check_ratings: true }, sensor: { checks: ['helper_answer:usual_cost', 'helper_answer:good_ratings'] } });
});

it('says when the backup AI had to answer, for an agent that has one', async () => {
  show([agent, slack, sensor]);
  fireEvent.click(screen.getByRole('button', { name: 'Change' }));
  expect(screen.queryByLabelText('Its backup AI had to answer')).toBeNull();
  cleanup();
  const backed = { ...agent, attributes: { ...agent.attributes, fallback_models: ['gpt-5.4-mini'] } };
  show([backed, slack, sensor], backed);
  fireEvent.click(screen.getByRole('button', { name: 'Change' }));
  fireEvent.click(screen.getByLabelText('Its backup AI had to answer'));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0][3]).toMatchObject({ health: { check_backup: true, check_cost: false }, sensor: { checks: ['helper_answer:backup_not_needed'] } });
});

it('is one line with Change and Turn off once it is set', async () => {
  show([agent, slack, sensor]);
  screen.getByText(/Tells you in Slack \(#support\) when a run fails\./);
  fireEvent.click(screen.getByRole('button', { name: 'Change' }));
  expect((screen.getByLabelText('Its tests stop passing') as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
  await waitFor(() => expect(save.mock.calls[0]?.[3]).toBeNull());
});

it('on Dagster+, points to the Alerts page', () => {
  const opened = vi.fn();
  window.addEventListener('designer:open-tab', (e) => opened((e as CustomEvent).detail), { once: true });
  render(<DeployedWarnings />);
  fireEvent.click(screen.getByRole('button', { name: 'Open Alerts' }));
  expect(opened).toHaveBeenCalledWith('alerts');
});
