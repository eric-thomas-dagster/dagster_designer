// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agentsApi, automationsApi, type DeployedKnowledge as Known } from '@/services/api';
import { DeployedKnowledge, useOf } from './DeployedKnowledge';

const known = (more: Partial<Known> = {}): Known => ({ asset: 'help_docs', code_location: 'shop', passages: 12, built: true, can_ask: true, lookups: 0, ratings: 0, last: null, learns: true, left_out: 0, since: null, counted: true, all: false, recent: [], wrong: [], ...more });
const rating = (good: boolean) => ({ at: '2027-01-14T00:00:00Z', good, passages: ['c1'] });
const show = (sensors: Record<string, { name: string; on: boolean }>, ...knowledge: Known[]) => {
  vi.spyOn(agentsApi, 'deployedKnowledge').mockResolvedValue({ knowledge, sensors });
  return render(<QueryClientProvider client={new QueryClient()}><DeployedKnowledge projectId="p" days={30} /></QueryClientProvider>);
};
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(agentsApi, 'knowledgeChecks').mockResolvedValue({ ready: false, asset: null, runs: [] });
});
afterEach(cleanup);

it('says in a sentence how it is used and rated', () => {
  expect(useOf(known(), 7)).toBe('Nothing was looked up in it in the last 7 days.');
  expect(useOf(known({ counted: false }), 7)).toContain('Nothing is counted yet');
  expect(useOf(known({ lookups: 27, all: true }), 7)).toContain('Looked up 27 times so far.');
  expect(useOf(known({ lookups: 2 }), 7)).toBe('Looked up twice in the last 7 days. Nobody rated an answer yet.');
  expect(useOf(known({ lookups: 5, ratings: 3, recent: [rating(true), rating(false), rating(true)] }), 7)).toBe('Looked up 5 times in the last 7 days. Of the last 3 ratings, 2 were good.');
  expect(useOf(known({ lookups: 5, ratings: 1, recent: [rating(false)] }), 7)).toContain('The last rating was bad.');
  // A library that doesn't say the ratings one by one.
  expect(useOf(known({ lookups: 1, ratings: 4, recent: null }), 7)).toBe('Looked up once in the last 7 days. Its answers were rated 4 times.');
});

it('shows the last ratings and the passages that go wrong', async () => {
  show({ shop: { name: 's', on: true } }, known({ lookups: 5, ratings: 2, recent: [rating(true), rating(false)], wrong: [{ passage: 'c9', says: 'Returns take 30 days', rated: 2 }] }));
  expect(await screen.findByText('Returns take 30 days')).toBeTruthy();
  expect(screen.getByText('rated twice')).toBeTruthy();
  expect(screen.getAllByRole('listitem', { name: /^(Good|Bad), / })).toHaveLength(2);
  expect(screen.getAllByRole('button').map((b) => b.textContent?.trim())).toEqual(['Look']);
});

it('turns the sensor on where it is off, and drafts it where there is none', async () => {
  const turn = vi.spyOn(automationsApi, 'turn').mockResolvedValue({ on: true });
  const draft = vi.spyOn(agentsApi, 'setUpReceipts').mockResolvedValue({} as any);
  const opened = vi.fn();
  window.addEventListener('designer:open-drafts', opened, { once: true });
  show({ shop: { name: 'context_receipts_usage_sensor', on: false } }, known(), known({ asset: 'faq', code_location: 'web' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Turn it on' }));
  await waitFor(() => expect(turn).toHaveBeenCalledWith('p', { kind: 'sensor', name: 'context_receipts_usage_sensor', code_location: 'shop' }, true));
  expect(opened).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Draft this change' }));
  await waitFor(() => expect(opened).toHaveBeenCalled());
  expect(draft).toHaveBeenCalledWith('p', 'web');
  // Off means nothing was counted, not that nobody looked.
  expect(screen.queryByText(/Nothing was looked up/)).toBeNull();
});

it('drafts learning from ratings where there are some, and says what is left out', async () => {
  const draft = vi.spyOn(agentsApi, 'setUpReceipts').mockResolvedValue({} as any);
  show({ shop: { name: 's', on: true } }, known({ ratings: 3, learns: false }), known({ asset: 'faq', left_out: 2 }), known({ asset: 'new', learns: false }));
  await screen.findByText('2 passages are left out, because they keep being rated badly.');
  fireEvent.click(screen.getByRole('button', { name: 'Draft this change' }));
  await waitFor(() => expect(draft).toHaveBeenCalledWith('p', 'shop', undefined, 'help_docs'));
});

it('asks a question with a run, and shows what that found', async () => {
  const ask = vi.spyOn(agentsApi, 'askKnowledge').mockResolvedValue({ run_id: 'r1' });
  vi.spyOn(agentsApi, 'knowledgeAnswer').mockResolvedValue({ status: 'done', passages: [{ text: 'Within 30 days.', source: 'returns' }] });
  show({ shop: { name: 's', on: true } }, known());
  fireEvent.change(await screen.findByRole('textbox', { name: /^Ask / }), { target: { value: ' How long? ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Look' }));
  expect(await screen.findByText('Within 30 days.')).toBeTruthy();
  expect(ask).toHaveBeenCalledWith('p', 'shop', 'help_docs', 'How long?');
});

it('says why it could not look, and offers the step it needs where there is none', async () => {
  vi.spyOn(agentsApi, 'askKnowledge').mockResolvedValue({ run_id: 'r1' });
  vi.spyOn(agentsApi, 'knowledgeAnswer').mockResolvedValue({ status: 'failed', problem: 'The key is missing.' });
  const draft = vi.spyOn(agentsApi, 'draftKnowledgeAsk').mockResolvedValue({} as any);
  show({ shop: { name: 's', on: true } }, known(), known({ asset: 'faq', can_ask: false }));
  fireEvent.change(await screen.findByRole('textbox', { name: /^Ask / }), { target: { value: 'How long?' } });
  fireEvent.click(screen.getByRole('button', { name: 'Look' }));
  expect(await screen.findByText('The key is missing.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Let me ask it' }));
  await waitFor(() => expect(draft).toHaveBeenCalledWith('p', 'shop', 'faq'));
});
