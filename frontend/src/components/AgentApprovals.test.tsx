// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { agentsApi, type Approval } from '@/services/api';
import { AgentApprovals } from './AgentApprovals';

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
