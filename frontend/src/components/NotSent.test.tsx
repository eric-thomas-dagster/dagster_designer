// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { agentsApi, type UnsentMessage } from '@/services/api';
import { NotSent } from './NotSent';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const show = (...messages: UnsentMessage[]) => {
  const asked = vi.spyOn(agentsApi, 'unsent').mockResolvedValue({ messages, ready: true });
  const { container } = render(<QueryClientProvider client={new QueryClient()}><NotSent projectId="p" assets={['inbox_answer']} /></QueryClientProvider>);
  return { asked, container };
};
const one = { asset: 'inbox_teams', run_id: 'r', at: 1, failed: 1, sent: 0, why: 'webhook rejected payload' };

it('says what was not sent, and why', async () => {
  show(one, { ...one, asset: 'inbox_email', failed: 2, sent: 3, why: null });
  expect((await screen.findByRole('alert')).textContent).toContain('webhook rejected payload');
  expect(screen.getByText('Its last message wasn’t sent.')).toBeTruthy();
  expect(screen.getByText('2 of its last 5 messages weren’t sent.')).toBeTruthy();
});

it('says nothing when all went out', async () => {
  const { asked, container } = show();
  await waitFor(() => expect(asked).toHaveBeenCalled());
  expect(container.innerHTML).toBe('');
});
