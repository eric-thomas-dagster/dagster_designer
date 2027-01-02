// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agentsApi, automationsApi, type DeployedAgent } from '@/services/api';
import { DeployedRules, ReceiptsLink, RunDeployed } from './DeployedParts';
import { NoRatings, RateAnswer } from './RateAnswer';

const agent = { name: 'inbox', code_location: 'shop', assets: ['inbox_answer'], steps: [], complete: true } as unknown as DeployedAgent;
const show = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
beforeEach(() => vi.restoreAllMocks());
afterEach(cleanup);

it('runs a live agent only after saying what that does, on what was typed', async () => {
  vi.spyOn(agentsApi, 'deployedSettings').mockResolvedValue({ source: { kind: 'literal', text: '{input}' }, steps: [] });
  const run = vi.spyOn(agentsApi, 'runDeployed').mockResolvedValue('r1');
  show(<RunDeployed projectId="p" agent={agent} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Run it' }));
  expect(screen.getByText(/This is the live agent/)).toBeTruthy();
  expect(run).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('What should it work on?'), { target: { value: ' A late order ' } });
  fireEvent.submit(screen.getByRole('form'));
  await waitFor(() => expect(run).toHaveBeenCalledWith('p', { code_location: 'shop', agent: 'inbox', input: 'A late order', input_tag: 'agentic/input' }));
  expect(await screen.findByText(/running on Dagster\+/)).toBeTruthy();
});

it('leaves an agent that Slack starts to Slack', async () => {
  const read = vi.spyOn(agentsApi, 'deployedSettings').mockResolvedValue({ source: { kind: 'literal', text: 'From {tag.slack/user}' }, steps: [] });
  show(<RunDeployed projectId="p" agent={agent} />);
  await waitFor(() => expect(read).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.queryByRole('button')).toBeNull();
});

it('shows the limits, to change as a draft', async () => {
  vi.spyOn(agentsApi, 'deployedSettings').mockResolvedValue({ steps: [], policy: { budget: {} } });
  show(<DeployedRules projectId="p" agent={agent} />);
  expect(await screen.findByText('What it may spend, ask and take')).toBeTruthy();
  expect(screen.getByRole('button').textContent).toBe('Set limits');
});

it('offers no thumbs where a rating would go nowhere, and leads to setting it up', async () => {
  const setUp = vi.fn();
  show(<NoRatings.Provider value="checking"><RateAnswer projectId="p" runId="r" asset="inbox_answer" /></NoRatings.Provider>);
  expect(screen.getByText(/Checking whether/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  cleanup();
  const live = (rating: any = null, small = false) => <NoRatings.Provider value={setUp}><RateAnswer small={small} projectId="p" runId="r" asset="inbox_answer" rating={rating} /></NoRatings.Provider>;
  show(live());
  expect(screen.queryByRole('button', { name: /good/i })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Set up ratings' }));
  expect(setUp).toHaveBeenCalled();
  cleanup();
  show(live({ good: true, note: '', at: '' }, true));
  expect(screen.getByText('Rated good.')).toBeTruthy();   // one given in Slack is still told
  expect(screen.queryByRole('button')).toBeNull();
});

it('says when a rating was not kept, and why', () => {
  show(<RateAnswer projectId="p" runId="r" asset="inbox_answer" rating={{ good: null, note: '', at: '', lost: 'The store is a file.' }} />);
  expect(screen.getByRole('alert').textContent).toBe('Your rating wasn’t kept. The store is a file.');
  expect(screen.getByRole('button', { name: 'Yes, good answer' }).getAttribute('aria-pressed')).toBe('false');
});

it('drafts what ratings need, turns the sensor on where it is off, and says when all is there', async () => {
  const state = vi.spyOn(agentsApi, 'deployedReceipts').mockResolvedValue({ sensor: null, receipts: false, rates: false });
  const draft = vi.spyOn(agentsApi, 'setUpReceipts').mockResolvedValue({} as any);
  const turn = vi.spyOn(automationsApi, 'turn').mockResolvedValue({ on: true });
  show(<ReceiptsLink projectId="p" agent={agent} />);
  fireEvent.click(await screen.findByRole('button', { name: /Draft this change/ }));
  await waitFor(() => expect(draft).toHaveBeenCalledWith('p', 'shop', 'inbox'));
  expect(state).toHaveBeenCalledWith('p', 'shop', ['inbox_answer']);
  cleanup();
  state.mockResolvedValue({ sensor: { name: 's_usage_sensor', on: false }, receipts: true, rates: true });
  show(<ReceiptsLink projectId="p" agent={agent} />);
  fireEvent.click(await screen.findByRole('button', { name: /Turn it on/ }));
  await waitFor(() => expect(turn).toHaveBeenCalledWith('p', { kind: 'sensor', name: 's_usage_sensor', code_location: 'shop' }, true));
  cleanup();
  state.mockResolvedValue({ sensor: { name: 's_usage_sensor', on: true }, receipts: true, rates: true });
  show(<ReceiptsLink projectId="p" agent={agent} />);
  expect(await screen.findByText(/Its answers can be rated/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});
