// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { runsApi } from '@/services/api';
import { LastRun, useLastRuns } from './LastRun';
import { suggestedName } from './PipelineForm';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });
const now = Date.now() / 1000;
const run = (job_name: string, status: string, start: number) => ({ run_id: `${job_name}${start}`, job_name, status, start_time: now + start, end_time: now + start + 5 });
let ask: (job: string) => void;
function Rows({ jobs }: { jobs: string[] }) {
  const { last, isStarting, started } = useLastRuns('p', true);
  ask = started;
  return <>{jobs.map((j) => <p key={j} aria-label={j}><LastRun run={last.get(j)} starting={isStarting(j)} /></p>)}</>;
}

it('says how the newest run of each pipeline went, and that one just asked for is starting until it shows up', async () => {
  const query = vi.spyOn(runsApi, 'query').mockResolvedValue({ runs: [run('a', 'FAILURE', -3600), run('b', 'SUCCESS', -7200), run('a', 'SUCCESS', -9000)] } as any);
  render(<QueryClientProvider client={new QueryClient()}><Rows jobs={['a', 'b', 'never']} /></QueryClientProvider>);
  await screen.findByText(/^Failed /);
  const says = (job: string) => screen.getByLabelText(job).textContent;
  expect(says('b')).toMatch(/^Ran /);
  expect(says('never')).toBe('');
  await act(async () => ask('a'));
  expect(says('a')).toBe('Starting…');
  query.mockResolvedValue({ runs: [run('a', 'STARTED', 1)] } as any);
  await act(async () => ask('b'));
  await screen.findByText('Running now');
});

it('calls a pipeline after what it runs', () => {
  expect(suggestedName([{ key: 'shop/orders', group: 'shop' }])).toBe('orders_refresh');
  expect(suggestedName([{ key: 'shop/orders', group: 'Shop models' }, { key: 'x', group: 'Shop models' }])).toBe('shop_models_refresh');
  expect(suggestedName([{ key: 'a', group: 'default' }, { key: 'b', group: 'default' }])).toBe('my_pipeline');
  expect(suggestedName([])).toBe('my_pipeline');
});
