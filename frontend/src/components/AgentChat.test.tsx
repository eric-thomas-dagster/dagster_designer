// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { answerFrom, cantChat, earlierChat, isTalker, live, tried, withBefore, type Said, type Talk } from '@/lib/agentChat';
import { agentsApi } from '@/services/api';
import { AgentChat } from './AgentChat';

beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const bot = { asset_name_prefix: 'helper', source: { kind: 'asked' }, steps: [{ id: 'find', op: 'llm_call' }, { id: 'answer', op: 'tool_use_loop' }] };
const show = (talk: Partial<Talk>, more = {}) => render(<QueryClientProvider client={new QueryClient()}>
  <AgentChat projectId="p" agent="helper" name="Helper" about="Nothing is saved." onClose={() => {}} talk={{ every: 5, ask: async () => 'j', look: async () => ({}), ...talk }} {...more} />
</QueryClientProvider>);
const say = (text: string) => { fireEvent.change(screen.getByLabelText('Message to Helper'), { target: { value: text } }); fireEvent.keyDown(screen.getByLabelText('Message to Helper'), { key: 'Enter' }); };

it('gives what was said before with every question, the newest when it gets long', () => {
  expect(withBefore([], 'Hi')).toBe('Hi');
  const before: Said[] = [{ who: 'you', text: 'x'.repeat(30_000) }, { who: 'you', text: 'Sales?' }, { who: 'agent', text: '', problem: 'No' }, { who: 'agent', text: '12 orders' }];
  expect(withBefore(before, 'And yesterday?')).toBe('The conversation so far:\n\nPerson: Sales?\n\nYou: 12 orders\n\nThe person now says:\n\nAnd yesterday?');
});

it('knows who can be talked to', () => {
  expect([isTalker(bot), isTalker({ source: { kind: 'slack' } }), isTalker({ source: { kind: 'upstream_asset' } })]).toEqual([true, true, false]);
  expect(cantChat({ ...bot, source: { kind: 'upstream_asset' } })).toBeNull();
  expect(cantChat({ ...bot, source: { kind: 'upstream_asset' } }, true)).toMatch(/something else/);
  expect(cantChat({ steps: [{ id: 'a', op: 'claude_cloud_task' }] })).toBeTruthy();
});

it('says what the last step that wrote something said', () => {
  const steps = { find: { state: 'done', text: 'notes', tools: ['run_sql', 'run_sql'], cost: 0.001 }, answer: { state: 'done', text: '12', tools: ['make_chart'], cost: 0.01 }, more: { state: 'skipped' } } as any;
  expect(answerFrom(bot, steps)).toEqual({ text: '12', cut: undefined, did: 'Used Run sql, Make chart · $0.01' });
});

it('asks on with the conversation, and keeps it for the next time', async () => {
  const ask = vi.fn(async (_: string) => 'j1');
  const look = vi.fn(async (id: string) => ({ answer: { id, text: 'We had **12** orders.' } }));
  const { unmount } = show({ ask, look });
  say('How many orders?');
  await screen.findByText('12');
  ask.mockResolvedValue('j2');
  say('And yesterday?');
  await waitFor(() => expect(ask).toHaveBeenLastCalledWith(expect.stringContaining('You: We had **12** orders.\n\nThe person now says:\n\nAnd yesterday?')));
  await waitFor(() => expect(screen.getAllByText('12')).toHaveLength(2));
  unmount();
  show({ ask, look });
  expect(screen.getByText('And yesterday?')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
  expect(earlierChat('p', 'helper')).toEqual([]);
});

it('waits on for an answer after it was closed, and can stop it', async () => {
  let now: any = { doing: 'Thinking…' };
  const stop = vi.fn(async () => { now = { answer: { id: 'j', text: '', problem: 'Stopped.' } }; });
  const { unmount } = show({ look: async () => now });
  say('Hi');
  await screen.findByText('Thinking…');
  expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
  unmount();
  show({ look: async () => now, stop });
  fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
  expect(await screen.findByText(/Stopped\./)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Change the question' }));
  expect((screen.getByLabelText('Message to Helper') as HTMLTextAreaElement).value).toBe('Hi');
});

it('says why nothing could be asked, and does not send the form around it', async () => {
  const around = vi.fn((e: any) => e.preventDefault());
  render(<form onSubmit={around}><QueryClientProvider client={new QueryClient()}>
    <AgentChat projectId="p" agent="helper" name="Helper" about="" onClose={() => {}} talk={{ every: 5, ask: async () => { throw new Error('No key yet'); }, look: async () => ({}) }} />
  </QueryClientProvider></form>);
  fireEvent.change(screen.getByLabelText('Message to Helper'), { target: { value: 'Hi' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(around).not.toHaveBeenCalled();
});

it('shows a chart, offers a file, and says when they are gone', async () => {
  show({ look: async (id) => ({ answer: { id, text: 'Here', files: [{ id: 'a', name: 'sales.png', type: 'image/png' }, { id: 'b', name: 'sales.pdf', type: 'application/pdf' }] } }) },
    { under: (_: Said, asked: string) => <span>asked: {asked}</span> });
  say('Draw it');
  const chart = await screen.findByAltText('sales.png');
  expect(chart.getAttribute('src')).toBe(agentsApi.tryFile('j', 'a'));
  expect(screen.getByText('sales.pdf').closest('a')?.getAttribute('download')).toBe('sales.pdf');
  expect(screen.getByText('asked: Draw it')).toBeTruthy();
  fireEvent.error(chart);
  expect(screen.getByText(/isn’t kept any more/)).toBeTruthy();
});

it('answers from a try here, and from a run on Dagster+', async () => {
  const status = vi.spyOn(agentsApi, 'tryStatus');
  status.mockResolvedValueOnce({ id: 'j', state: 'running', error: null, steps: { find: { state: 'done' }, answer: { state: 'running' } } });
  expect(await tried('p', bot).look('j')).toEqual({ doing: 'Working on Answer…' });
  status.mockResolvedValueOnce({ id: 'j', state: 'failed', error: 'No key', steps: {} });
  expect((await tried('p', bot).look('j')).answer?.problem).toBe('No key');
  const run = vi.spyOn(agentsApi, 'runDeployed').mockResolvedValue('r1');
  const there = live('p', { name: 'helper', code_location: 'shop', assets: ['helper_answer'] });
  expect(await there.ask('Hi')).toBe('r1');
  expect(run).toHaveBeenCalledWith('p', { code_location: 'shop', agent: 'helper', input: 'Hi' });
  const receipt = vi.spyOn(agentsApi, 'receipt');
  receipt.mockResolvedValueOnce({ ready: true, receipt: { status: 'QUEUED', steps: [] } as any });
  expect((await there.look('r1')).doing).toBe('Starting on Dagster+…');
  receipt.mockResolvedValueOnce({ ready: true, receipt: { status: 'SUCCESS', cost: 0.02, steps: [{ text: 'Hello' }] } as any });
  expect((await there.look('r1')).answer).toMatchObject({ id: 'r1', text: 'Hello', did: '$0.02' });
  receipt.mockResolvedValueOnce({ ready: true, receipt: { status: 'FAILURE', steps: [] } as any });
  expect((await there.look('r1')).answer?.problem).toMatch(/didn’t finish/);
});
