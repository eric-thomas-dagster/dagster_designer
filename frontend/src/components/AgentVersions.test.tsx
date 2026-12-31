// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as saving from '@/lib/changeStep';
import type { AgentRun } from '@/lib/agentHistory';
import { agentsApi, type AgentVersions as Kept } from '@/services/api';
import { AgentVersions } from './AgentVersions';
import { notify } from './Notifications';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const settings = (words: string, more = {}) => ({ asset_name_prefix: 'inbox', steps: [{ id: 'answer', op: 'llm_call', system_prompt: words }], ...more });
const NOW = Date.now() / 1000, DAY = 86_400;
const kept = (n: number, over: Partial<Kept> = {}): Kept => {
  const versions = Array.from({ length: n }, (_, i) => ({ id: `c${i}`, at: NOW - (i + 1) * DAY, note: '', settings: settings(`Words ${i}`), version: `v${i}` }));
  return { versions, more: false, now: versions[0] ?? { at: NOW, settings: settings('New'), version: 'new' }, kept: n > 0, can_keep: true, not_by_itself: null, known: [], ...over };
};
const run = (days: number, version: string): AgentRun => ({ run_id: `r${days}`, at: NOW - days * DAY, ok: true, version, cost: 0.02, seconds: 1, tokens: 1, cost_known: true, steps: {} });
const agent: any = { id: 'inbox', component_type: 'x.AgenticPipelineComponent', attributes: settings('New') };
const show = (data: Kept | null, runs: AgentRun[] = [], ratings = {}) => {
  if (data) vi.spyOn(agentsApi, 'versions').mockResolvedValue(data);
  vi.spyOn(agentsApi, 'ratings').mockResolvedValue({ inbox_answer: ratings } as any);
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AgentVersions projectId="p" name="Inbox" agent={data ? agent : undefined} asset="inbox_answer" runs={runs} /></QueryClientProvider>);
};

it('shows the newest few with how each did, and the rest on a click', async () => {
  show(kept(5), [run(0.5, 'v0'), run(1.5, 'v1')], { 'r1.5': { good: true, note: '', at: '' } });
  expect(await screen.findAllByRole('button', { name: /^Go back to the version/ })).toHaveLength(2); // not on the one of now
  expect(await screen.findByText('1 run · 1 of 1 rated good · usually $0.02')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Show all 5' }));
  expect(screen.getAllByRole('button', { name: /^Go back to the version/ })).toHaveLength(4);
});

it('says that each change is kept, with nothing to click', async () => {
  show(kept(0));
  expect(await screen.findByText(/Designer keeps each change it makes/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

it('keeps it when asked, and says why it does not by itself', async () => {
  show(kept(0, { not_by_itself: 'Git asks for your signature.' }));
  const keep = vi.spyOn(agentsApi, 'keepVersion').mockResolvedValue(kept(1));
  expect(await screen.findByText(/Git asks for your signature\. So Designer doesn’t/)).toBeTruthy();
  expect(keep).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Keep this version' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep this version' })).toBeNull());
});

it('says what going back changes, keeps the one of now, goes back and can be undone', async () => {
  const old = { id: 'a', at: NOW - DAY, note: 'Friendlier', settings: settings('Old words', { llm_resource_key: 'my_ai' }), version: 'v1' };
  const now = settings('New', { policy: { budget: 1 } });
  show(kept(0, { not_by_itself: 'Git asks for your signature.', versions: [old], now: { at: NOW, settings: now, version: 'new' } }));
  const order: string[] = [];
  vi.spyOn(agentsApi, 'keepVersion').mockImplementation(async () => { order.push('keep'); return kept(2); });
  const change = vi.spyOn(saving, 'changeStep').mockImplementation(() => { order.push('change'); return { shown: true, saved: Promise.resolve(true) }; });
  const told = vi.spyOn(notify, 'success');
  fireEvent.click(await screen.findByRole('button', { name: /^Go back to the version/ }));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText('Answer: 1 line of the instructions')).toBeTruthy();
  expect(dialog.getByRole('alert').textContent).toContain('It used My ai then');
  expect(dialog.getAllByText('Old words')[0]).toBeTruthy();
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: 'Go back' }));
  await waitFor(() => expect(told).toHaveBeenCalled());
  expect(order).toEqual(['keep', 'change']);
  expect(change).toHaveBeenCalledWith('p', 'inbox', { steps: old.settings.steps, llm_resource_key: 'my_ai' }, ['policy']);
  told.mock.calls[0][1]!.action!.onClick();
  expect(change).toHaveBeenLastCalledWith('p', 'inbox', { steps: now.steps, policy: { budget: 1 } }, ['llm_resource_key']);
});

it('changes nothing when the one of now could not be kept', async () => {
  show(kept(2, { not_by_itself: 'Git asks for your signature.', kept: false, now: { at: NOW, settings: settings('New'), version: 'new' } }));
  vi.spyOn(agentsApi, 'keepVersion').mockRejectedValue(new Error('Git couldn’t keep it.'));
  const change = vi.spyOn(saving, 'changeStep');
  fireEvent.click((await screen.findAllByRole('button', { name: /^Go back to the version/ }))[0]);
  fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
  expect((await screen.findByText(/Nothing was changed/))).toBeTruthy();
  expect(change).not.toHaveBeenCalled();
});

it('on Dagster+ says when it changed, without a way back', async () => {
  const { container } = show(null, [run(1, 'b'), run(2, 'a')]);
  expect(screen.getByText(/This comes from its runs/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  cleanup();
  expect(container.textContent).toBe('');
  expect(show(null, [run(1, 'a')]).container.textContent).toBe('');
});
