// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const planFix = vi.fn(); const draftFix = vi.fn();
vi.mock('@/services/api', () => ({ runsApi: { planFix: (...a: unknown[]) => planFix(...a), draftFix: (...a: unknown[]) => draftFix(...a) } }));
vi.mock('./AiFixPanel', () => ({ AiFixPanel: ({ errorText }: { errorText: string }) => <p>{errorText}</p> }));
vi.mock('./Notifications', () => ({ notify: { success: vi.fn() } }));
vi.mock('@/hooks/useProject', () => ({ useProjectStore: {} }));
import { RunFix } from './RunFix';

afterEach(() => { cleanup(); vi.clearAllMocks(); });
const show = (live: boolean, signIn = false) => render(<RunFix projectId="p" runId="r" live={live} name="Orders" said="A typo." signIn={signIn} />);

it('shows the change before it is saved, and saves that one', async () => {
  planFix.mockResolvedValue({ id: 'x1', repository: 'o/r', path: 'a', url: 'https://github.com/o/r', difference: '-order.csv\n+orders.csv', why: 'The file has an s.' });
  draftFix.mockResolvedValue({});
  const opened = vi.fn(); window.addEventListener('designer:open-drafts', opened);
  show(true);
  fireEvent.click(screen.getByRole('button', { name: 'Draft a fix' }));
  await screen.findByText('+orders.csv');
  expect(draftFix).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save as a draft' }));
  await waitFor(() => expect(opened).toHaveBeenCalled());
  expect(draftFix).toHaveBeenCalledWith('p', 'r', 'x1', 'Fix Orders');
});
it('says why no change would help', async () => {
  planFix.mockRejectedValue({ response: { data: { detail: 'The key ran out.' } } });
  show(true);
  fireEvent.click(screen.getByRole('button', { name: 'Draft a fix' }));
  await screen.findByText('The key ran out.');
});
it('uses Claude Code in a local project, and waits for the sign-in on a live one', () => {
  show(false);
  fireEvent.click(screen.getByRole('button', { name: 'Fix it' }));
  expect(screen.getByText(/A typo/)).toBeTruthy();
  cleanup();
  expect(show(true, true).container.innerHTML).toBe('');
});
