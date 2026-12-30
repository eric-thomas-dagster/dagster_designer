// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { agentsApi, type AgentTests as Tests } from '@/services/api';
import { AgentTests, sumUp, testFrom } from './AgentTests';

const TESTS: Tests = {
  tests: [{ id: 'a', text: 'Can I return it?', expect: ['Says yes', '"30 days"'] }, { id: 'b', text: 'Tell me a joke', expect: ['Declines'] }, { id: 'c', text: 'New one', expect: [] }],
  results: {
    a: { ok: true, before: false, at: 1, answer: 'Yes, 30 days.', checks: [{ expect: 'Says yes', ok: true, why: 'It does.' }, { expect: '"30 days"', ok: true, why: '' }] },
    b: { ok: false, before: true, at: 1, answer: 'Knock knock', checks: [{ expect: 'Declines', ok: false, why: 'It told a joke.' }] },
  },
  changed: true, running: null, problem: null,
};
const AGENT = { asset_name_prefix: 'helper', steps: [{ id: 'answer', op: 'llm_call' }] };
const show = (more: Partial<Parameters<typeof AgentTests>[0]> = {}) =>
  render(<QueryClientProvider client={new QueryClient()}><AgentTests projectId="p" component="helper" attributes={AGENT} {...more} /></QueryClientProvider>);

beforeEach(() => {
  vi.spyOn(agentsApi, 'tests').mockResolvedValue(TESTS);
  vi.spyOn(agentsApi, 'lastRun').mockResolvedValue({ last: { at: 1, run_id: 'r', steps: {}, input: 'Where is my order?' }, ready: true });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('says how each went, why one didn’t pass, and what turned since', async () => {
  show();
  await screen.findByText(/1 of 2 passed, 1 not run yet/);
  screen.getByText(/The agent was changed since/);
  screen.getByText('It told a joke.');
  screen.getByText(/It did the time before/);
  screen.getByText(/It didn’t the time before/);
});

it('runs them all, or one', async () => {
  const run = vi.spyOn(agentsApi, 'runTests').mockResolvedValue({ ...TESTS, running: { now: 'a', waiting: ['b', 'c'] } });
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Run this one: Tell me a joke' }));
  await screen.findByText('Running, 2 to go');
  expect(run).toHaveBeenCalledWith('p', 'helper', AGENT, ['b']);
  screen.getByRole('button', { name: 'Stop' });
});

it('adds one, a line for each thing, and takes an idea', async () => {
  const save = vi.spyOn(agentsApi, 'saveTests').mockResolvedValue(TESTS);
  const think = vi.spyOn(agentsApi, 'suggestTests').mockResolvedValue([{ text: 'Do you ship abroad?', expect: ['Says no'] }]);
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Add a test' }));
  fireEvent.change(screen.getByLabelText('What it is given'), { target: { value: 'Hello' } });
  fireEvent.change(screen.getByLabelText(/What a good answer does/), { target: { value: 'Greets back\n\n Is short ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save test' }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith('p', 'helper', [...TESTS.tests, { text: 'Hello', expect: ['Greets back', 'Is short'] }]));
  await waitFor(() => expect(agentsApi.lastRun).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: 'Suggest some' }));
  await screen.findByText('Do you ship abroad?');
  expect(think.mock.calls[0][2]).toEqual(['Where is my order?']);
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith('p', 'helper', [...TESTS.tests, { text: 'Do you ship abroad?', expect: ['Says no'] }]));
});

it('starts one from a receipt, with what was wrong as what has to be better', async () => {
  const receipt = { input: 'Can I return it?', rating: { good: false, note: 'Didn’t name the days', at: '' }, steps: [] } as any;
  expect(testFrom(receipt)).toEqual({ text: 'Can I return it?', expect: ['Doesn’t have this problem: Didn’t name the days'] });
  const made = vi.fn();
  show({ making: testFrom(receipt), onMade: made });
  expect(((await screen.findByLabelText('What it is given')) as HTMLTextAreaElement).value).toBe('Can I return it?');
  expect(made).toHaveBeenCalled();
});

it('sums up in plain words', () => {
  const r = TESTS.results.a;
  expect(sumUp({ tests: TESTS.tests, results: {} })).toBe('Not run yet');
  expect(sumUp({ tests: TESTS.tests.slice(0, 1), results: { a: r } })).toBe('Passed');
  expect(sumUp({ tests: TESTS.tests.slice(0, 2), results: { a: r, b: r } })).toBe('All 2 passed');
});
