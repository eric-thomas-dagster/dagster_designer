// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { agentsApi, knowledgeApi, type AgentReceipt as Receipt } from '@/services/api';
import { AgentReceipt } from './AgentReceipt';
import { RateAnswer } from './RateAnswer';

const RECEIPT: Receipt = {
  run_id: 'r1', status: 'SUCCESS', at: 1000, started_by: 'the schedule every_morning', input: 'Can I send it back?', partition: null, cost: 0.02, cost_known: true, tokens: 1200, seconds: 4, version: 'v1', rating: null,
  steps: [
    { id: 'look_it_up', asset: 'a_look', op: 'tool_use_loop', state: 'done', text: 'Found the rule.', cost: 0.01, calls: [{ tool: 'docs search_knowledge', asked: 'refunds', gave: '30 days', more: true }, { tool: 'Bash', error: 'denied' }] },
    { id: 'answer', asset: 'a_answer', op: 'llm_call', state: 'done', text: 'Yes, within 30 days.', cost: 0.01 },
  ],
  lookups: [{ knowledge: 'help_docs', at: '', passages: ['p1', 'p1', 'gone'] }],
};
const show = (node: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

beforeEach(() => {
  vi.spyOn(agentsApi, 'ratings').mockResolvedValue({});
  vi.spyOn(agentsApi, 'receipt').mockResolvedValue({ receipt: RECEIPT, ready: true });
  vi.spyOn(knowledgeApi, 'read').mockResolvedValue({ passages: [{ id: 'p1', text: 'You can return it for 30 days.', title: 'Returns', source: '', url: null }] } as any);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('says what went in, what it did, what it looked up and what it answered', async () => {
  show(<AgentReceipt projectId="p" name="Helper" runId="r1" assets={['a_look', 'a_answer']} onClose={() => {}} />);
  await screen.findByText('Can I send it back?');
  screen.getByText(/started by the schedule every_morning/);
  screen.getByText(/Used its tools 2 times/);
  screen.getByText(/1 didn’t work/);
  screen.getByText('Yes, within 30 days.');
  expect(await screen.findAllByText('You can return it for 30 days.')).not.toHaveLength(0);
  screen.getByText(/isn’t in it any more/);
  // The answer comes before how it got there.
  expect(screen.getByText('What it answered').compareDocumentPosition(screen.getByText('What it did')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  screen.getByText('What it looked up in Help docs');
  screen.getByText('2 passages'); // the same one twice counts once
});

it('keeps a no with what was wrong, and takes it back', async () => {
  const rate = vi.spyOn(agentsApi, 'rate').mockResolvedValue();
  const { rerender } = show(<RateAnswer projectId="p" runId="r1" asset="a_look" version="v1" rating={null} />);
  fireEvent.click(screen.getByRole('button', { name: 'No, not good' }));
  await waitFor(() => expect(rate).toHaveBeenLastCalledWith('p', { run_id: 'r1', asset: 'a_look', version: 'v1', good: false }));
  rerender(<QueryClientProvider client={new QueryClient()}><RateAnswer projectId="p" runId="r1" asset="a_look" rating={{ good: false, note: '', at: '' }} /></QueryClientProvider>);
  fireEvent.change(screen.getByLabelText('What was wrong?'), { target: { value: 'Wrong price' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(rate).toHaveBeenLastCalledWith('p', expect.objectContaining({ good: false, note: 'Wrong price' })));
  fireEvent.click(screen.getByRole('button', { name: 'No, not good' }));
  await waitFor(() => expect(rate).toHaveBeenLastCalledWith('p', expect.objectContaining({ good: null })));
});
