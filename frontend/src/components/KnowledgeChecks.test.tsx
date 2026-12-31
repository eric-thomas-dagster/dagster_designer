// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agentsApi, type KnowledgeCheckState } from '@/services/api';
import { KnowledgeChecks } from './KnowledgeChecks';

const GOOD = { question: 'How long?', found: ['30 days'], missing: [], hit: true, rank: 2, pages: ['returns.md'] };
const BAD = { question: 'Who pays?', found: [], missing: ['customer'], hit: false, rank: null, pages: ['shipping.md', 'shipping.md'] };
const run = (at: number, score: number, results?: any[]) => ({ at, run_id: `r${at}`, score, passed: score >= 0.6, questions: 2, results });
const show = (state: Partial<KnowledgeCheckState>, props = {}) => {
  vi.spyOn(agentsApi, 'knowledgeChecks').mockResolvedValue({ ready: true, asset: 'docs_eval', runs: [], ...state });
  const did = { onSave: vi.fn(async () => {}), onRun: vi.fn(async () => {}) };
  render(<QueryClientProvider client={new QueryClient()}><KnowledgeChecks projectId="p" asset="docs" {...did} {...props} /></QueryClientProvider>);
  return did;
};
beforeEach(() => vi.restoreAllMocks());
afterEach(cleanup);

it('says how it went, what is missing, and that it changed since', async () => {
  const did = show({ runs: [run(200, 0.5, [GOOD, BAD]), run(100, 1)], built: 300 });
  await screen.findByText('Not good enough, 50%');
  screen.getByText(/It found what it should for 1 of 2 questions/);
  screen.getByText('customer is missing');
  screen.getByText('It found: shipping.md');
  screen.getByText(/It was built again after that/);
  expect(screen.queryByText('How long?')).toBeNull();
  fireEvent.click(screen.getByText('Show all questions'));
  screen.getByText('The right page came as number 2.');
  expect(screen.getByRole('list', { name: /How it went before/ }).children).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Ask again' }));
  await waitFor(() => expect(did.onRun).toHaveBeenCalledWith('docs_eval'));
});

it('takes questions, by hand or from AI, and saves them', async () => {
  vi.spyOn(agentsApi, 'suggestKnowledgeChecks').mockResolvedValue([{ question: 'Where to?', expected_terms: ['Norway'] }]);
  const did = show({ asset: null });
  fireEvent.click(await screen.findByRole('button', { name: 'Check it' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
  screen.getByText('Add at least one question.');
  fireEvent.click(screen.getByRole('button', { name: 'Suggest questions' }));
  await screen.findByDisplayValue('Norway');
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '0.8' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(did.onSave).toHaveBeenCalledWith({ golden_set: [{ question: 'Where to?', expected_terms: ['Norway'] }], k: 5, min_score: 0.8 }));
});

it('gets what a deployed one asks only when somebody wants to change it', async () => {
  const load = vi.fn(async () => ({ golden_set: [{ question: 'How long?', expected_terms: ['30 days'] }], k: 8, min_score: 0.75 }));
  show({}, { load, location: 'shop', saves: 'Draft this change' });
  await screen.findByText('Its questions were not asked yet.');
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Change the questions' }));
  await screen.findByDisplayValue('How long?');
  screen.getByDisplayValue('75%');
  screen.getByRole('button', { name: 'Draft this change' });
});

it('waits for Dagster to know one that was just added', async () => {
  show({ asset: null }, { asks: { golden_set: [] } });
  await screen.findByText('Dagster is reading its questions…');
  vi.spyOn(agentsApi, 'knowledgeChecks').mockResolvedValue({ ready: true, asset: 'docs_eval', runs: [] });
  await screen.findByText('Its questions were not asked yet.', {}, { timeout: 4500 });
});
