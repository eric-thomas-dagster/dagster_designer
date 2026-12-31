// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { agentsApi, type Approval } from '@/services/api';
import { AgentApprovals, AskedHere } from './AgentApprovals';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const asked: Approval = { component: 'a1', agent: 'review_note', step: 'ok', key: 'ok', asked_at: null, summary: '', preview: 'Send it?', fingerprint: 'f', resumes: true };
const show = async (a: Approval) => {
  vi.spyOn(agentsApi, 'approvals').mockResolvedValue({ approvals: [a] });
  render(<QueryClientProvider client={new QueryClient()}><AgentApprovals projectId="p" /></QueryClientProvider>);
  await screen.findByText('Send it?');
};

it('says why something you approved is asked again', async () => {
  await show({ ...asked, again: true });
  expect(screen.getByText(/You already approved this/)).toBeTruthy();
});

it('does not say so the first time', async () => {
  await show(asked);
  expect(screen.queryByText(/You already approved this/)).toBeNull();
});

it('shows the answer once, and not its start again', async () => {
  vi.spyOn(agentsApi, 'approvals').mockResolvedValue({ approvals: [{ ...asked, summary: '**Sales**\n12 orders... [+15 chars]', preview: '**Sales**\n12 orders and one refund' }] });
  render(<QueryClientProvider client={new QueryClient()}><AgentApprovals projectId="p" /></QueryClientProvider>);
  expect((await screen.findByText('Sales')).tagName).toBe('STRONG');
  expect(screen.getAllByText(/12 orders/)).toHaveLength(1);
  expect(screen.queryByText(/chars\]/)).toBeNull();
});

it('asks where the result would be, and says what happens after an answer', async () => {
  for (const [button, said] of [['Approve', /carries on by itself/], ['Reject', /stopped here/]] as const) {
    const waiting = vi.spyOn(agentsApi, 'approvals').mockResolvedValue({ approvals: [asked] });
    vi.spyOn(agentsApi, 'decide').mockImplementation(async () => { waiting.mockResolvedValue({ approvals: [] }); return undefined as never; });
    render(<QueryClientProvider client={new QueryClient()}><AskedHere projectId="p" assetKey="shop/review_note_ok" otherwise="Run this step" /></QueryClientProvider>);
    fireEvent.click(await screen.findByText(button));
    expect(await screen.findByText(said)).toBeTruthy();
    cleanup();
  }
});

it('leaves a step alone that nobody has to answer', async () => {
  vi.spyOn(agentsApi, 'approvals').mockResolvedValue({ approvals: [asked] });
  render(<QueryClientProvider client={new QueryClient()}><AskedHere projectId="p" assetKey="review_note_draft" otherwise="Run this step" /></QueryClientProvider>);
  expect(await screen.findByText('Run this step')).toBeTruthy();
});

it('shows the start of a long answer, and the rest on a click', async () => {
  await show(asked);
  expect(screen.queryByRole('button', { name: 'Read all of it' })).toBeNull();
  cleanup();
  await show({ ...asked, preview: ['Send it?', ...Array.from({ length: 12 }, (_, i) => `Line ${i}`)].join('\n\n') });
  fireEvent.click(screen.getByRole('button', { name: 'Read all of it' }));
  expect(screen.getByRole('button', { name: 'Show less' })).toBeTruthy();
});
