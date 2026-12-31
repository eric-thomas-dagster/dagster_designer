// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useProjectStore } from '@/hooks/useProject';
import { agentsApi, agentToolsApi, type AgentTests as Tests } from '@/services/api';
import { AgentTests, DeployedTests, sumUp, testFrom } from './AgentTests';

const TESTS: Tests = {
  tests: [{ id: 'a', text: 'Can I return it?', expect: ['Says yes', '"30 days"'] }, { id: 'b', text: 'Tell me a joke', expect: ['Declines'] }, { id: 'c', text: 'New one', expect: [] }],
  results: {
    a: { ok: true, before: false, at: 1, answer: 'Yes, 30 days.', checks: [{ expect: 'Says yes', ok: true, why: 'It does.' }, { expect: '"30 days"', ok: true, why: '' }] },
    b: { ok: false, before: true, at: 1, answer: 'Knock knock', checks: [{ expect: 'Declines', ok: false, why: 'It told a joke.' }] },
  },
  changed: true, running: null, problem: null, kept: 'file', ready: true,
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

it('keeps one that passed to a line, with what was checked a click away', async () => {
  show();
  const checked = await screen.findByText('What it answered, and what was checked');
  expect(checked.closest('details')!.textContent).toContain('Says yes');
  expect(screen.getByText('It told a joke.').closest('details')).toBeNull();
});

it('runs them all, or one', async () => {
  const run = vi.spyOn(agentsApi, 'runTests').mockResolvedValue({ ...TESTS, running: { now: 'a', waiting: ['b', 'c'] } });
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Run this one: Tell me a joke' }));
  await screen.findByText('Running, 2 to go');
  expect(run).toHaveBeenCalledWith('p', 'helper', AGENT, ['b'], false, { looking: [], without: [] });
  screen.getByRole('button', { name: 'Stop' });
});

it('knows what charts and files can do, which is not on the list of connections', async () => {
  const server = (id: string, type: string) => ({ id, component_type: `dagster_community_components.${type}Component`, attributes: { mcp_server_resource_key: `${id}_key` } });
  useProjectStore.setState({ currentProject: { id: 'p', components: [server('charts', 'ReportToolsServer'), server('tables', 'ContextSqlToolServer')] } as any });
  vi.spyOn(agentToolsApi, 'list').mockResolvedValue({ servers: [{ step: 'tables', name: 'tables_key' }] as any, offered: [] });
  const tool = (name: string) => ({ name, description: '', read_only: null, inputs: {} });
  const ask = vi.spyOn(agentToolsApi, 'tools').mockImplementation(async (_, step) => ({ name: step, tools: [tool(step === 'charts' ? 'make_chart' : 'list_tables')] }) as any);
  const run = vi.spyOn(agentsApi, 'runTests').mockResolvedValue(TESTS);
  try {
    show({ attributes: { asset_name_prefix: 'helper', steps: [{ id: 'answer', op: 'claude_code', allowed_tools: [], mcp_servers: [{ server_resource_key: 'charts_key' }, { server_resource_key: 'tables_key' }] }] } });
    await screen.findByText(/Left out: make chart/i);
    expect(screen.queryByText(/couldn’t be read/)).toBeNull();
    expect(ask.mock.calls.map((c) => c[1])).toEqual(['charts', 'tables']);
    fireEvent.click(screen.getByRole('button', { name: 'Run this one: Tell me a joke' }));
    await waitFor(() => expect(run.mock.calls[0][5]).toEqual({ looking: ['list_tables'], without: ['make_chart'] }));
  } finally {
    useProjectStore.setState({ currentProject: null });
  }
});

it('adds one, a line for each thing, and takes an idea', async () => {
  const save = vi.spyOn(agentsApi, 'saveTests').mockResolvedValue(TESTS);
  const think = vi.spyOn(agentsApi, 'suggestTests').mockResolvedValue([{ text: 'Do you ship abroad?', expect: ['Says no'] }]);
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Add a test' }));
  fireEvent.change(screen.getByLabelText('What it is given'), { target: { value: 'Hello' } });
  fireEvent.change(screen.getByLabelText(/What a good answer does/), { target: { value: 'Greets back\n\n Is short ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save test' }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith('p', 'helper', [...TESTS.tests, { text: 'Hello', expect: ['Greets back', 'Is short'] }], { looking: [], without: [] }));
  await waitFor(() => expect(agentsApi.lastRun).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: 'Suggest some' }));
  await screen.findByText('Do you ship abroad?');
  expect(think.mock.calls[0][2]).toEqual(['Where is my order?']);
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith('p', 'helper', [...TESTS.tests, { text: 'Do you ship abroad?', expect: ['Says no'] }], { looking: [], without: [] }));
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

it('says that they run together when Dagster runs them', async () => {
  vi.spyOn(agentsApi, 'tests').mockResolvedValue({ ...TESTS, kept: 'dagster', running: { now: null, waiting: ['a', 'b'] } });
  show();
  await screen.findByText(/Running 2 of them/);
  expect(screen.getAllByText('Running')).toHaveLength(2);
  screen.getByText(/The tests are a step of this project/);
});

it('says when Dagster can’t tell yet how they went', async () => {
  vi.spyOn(agentsApi, 'tests').mockResolvedValue({ ...TESTS, kept: 'dagster', ready: false, results: {}, changed: false });
  show();
  await screen.findByText(/Dagster is reading them/);
});

it('runs the ones on Dagster+, and drafts a change to them', async () => {
  const of = { code_location: 'shop', agent: 'helper' };
  vi.spyOn(agentsApi, 'deployedTests').mockResolvedValue({ ...TESTS, kept: 'dagster' });
  const run = vi.spyOn(agentsApi, 'runDeployedTests').mockResolvedValue();
  const draft = vi.spyOn(agentsApi, 'draftTests').mockResolvedValue();
  render(<QueryClientProvider client={new QueryClient()}><DeployedTests projectId="p" location="shop" agent="helper" /></QueryClientProvider>);
  await screen.findByText(/1 of 2 passed/);
  fireEvent.click(screen.getByRole('button', { name: 'Delete it: New one' }));
  await screen.findByText(/aren’t on Dagster\+ yet/);
  screen.getByText(/1 of 2 passed/); // what wasn't changed keeps how it went
  expect((screen.getByRole('button', { name: 'Run all 2' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Draft this change' }));
  await waitFor(() => expect(draft).toHaveBeenCalledWith('p', { ...of, tests: TESTS.tests.slice(0, 2) }));
  fireEvent.click(await screen.findByRole('button', { name: 'Run all 3' }));
  await waitFor(() => expect(run).toHaveBeenCalledWith('p', { ...of, only: undefined }));
  await screen.findByText(/Running 3 of them/);
});
