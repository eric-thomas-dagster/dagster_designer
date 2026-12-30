// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Happened } from '@/lib/today';
import { agentsApi } from '@/services/api';
import { TodayStory } from './TodayStory';

const NOW = 1_800_000_000;
const item: Happened = { id: 'inbox', name: 'inbox', at: NOW - 7200, times: 1, failed: 0, lastFailed: false, going: false, runId: 'r1', cost: 0.03, agent: 'inbox' };
const receipt = { steps: [{ id: 'replies', state: 'done', text: 'Six replies' }, { id: 'approval', state: 'done', text: 'Six replies, checked', decided: { yes: true, by: 'Dagster Designer' } }] };
const show = (over: object = {}) => render(<QueryClientProvider client={new QueryClient()}><TodayStory projectId="p" days={1} items={[item]} agents={[{ id: 'inbox', name: 'inbox', saves: ['inbox_replies'], order: [] }]} waiting={[]} next={[]} now={NOW} answers {...over} /></QueryClientProvider>);
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('shows what an agent said last, and that somebody approved it', async () => {
  vi.spyOn(agentsApi, 'receipt').mockResolvedValue({ receipt, ready: true } as any);
  show();
  expect(await screen.findByText('Six replies, checked')).toBeTruthy();
  expect(screen.getByText('Approved in Designer')).toBeTruthy();
  expect(screen.getByText(/finished 2 hours ago. Cost \$0.03/)).toBeTruthy();
});

it('says that one waits, and nothing about an earlier yes', async () => {
  const asked = vi.spyOn(agentsApi, 'receipt').mockResolvedValue({ receipt, ready: true } as any);
  show({ waiting: ['inbox'] });
  await vi.waitFor(() => expect(asked).toHaveBeenCalled());
  expect(await screen.findByText(/stopped to ask you, 2 hours ago/)).toBeTruthy();
  expect(screen.queryByText('Approved in Designer')).toBeNull();
});

it('reads no answers of a live deployment', () => {
  const asked = vi.spyOn(agentsApi, 'receipt');
  show({ answers: false });
  expect(asked).not.toHaveBeenCalled();
});
