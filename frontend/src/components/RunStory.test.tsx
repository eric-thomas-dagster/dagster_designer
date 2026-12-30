// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const explain = vi.fn();
vi.mock('@/services/api', () => ({ runsApi: { explain: (...a: unknown[]) => explain(...a) }, aiApi: { providers: async () => ({}) } }));
vi.mock('./AiProgramButtons', () => ({ AiProgramButtons: ({ onChange }: any) => <button onClick={() => onChange({ any_available: true })}>Use Claude Code</button> }));
const openSettings = vi.fn();
vi.mock('./SettingsDialog', () => ({ openSettings: (tab?: string) => openSettings(tab) }));
import { RunStory } from './RunStory';

beforeEach(() => { explain.mockReset(); openSettings.mockReset(); });
afterEach(cleanup);
const show = () => render(<QueryClientProvider client={new QueryClient()}><RunStory projectId="p" runId="r" onClose={() => {}} /></QueryClientProvider>);

it('explains, then answers a question knowing what was said', async () => {
  explain.mockResolvedValueOnce({ answer: 'The file was missing.', tools_used: [] }).mockResolvedValueOnce({ answer: 'Put it back.', tools_used: ['get_run'] });
  show();
  await screen.findByText('The file was missing.');
  fireEvent.change(screen.getByLabelText('Ask about this run'), { target: { value: 'How do I fix it?' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
  await screen.findByText('Put it back.');
  expect(explain.mock.calls[1]).toEqual(['p', 'r', 'How do I fix it?', [{ role: 'assistant', content: 'The file was missing.' }]]);
  expect(screen.getByText('Also looked in Dagster+')).toBeTruthy();
});
it('links the code it read, and says what keeps it from reading it', async () => {
  explain.mockResolvedValueOnce({ answer: 'A typo.', tools_used: [], read: [{ file: 'src/shop/defs/orders/defs.yaml', line: 4, url: 'https://github.com/o/r/blob/c/x#L4' }], code_note: 'Sign in to GitHub, and the code in o/r can be read too.' });
  show();
  expect((await screen.findByRole('link', { name: 'orders/defs.yaml, line 4' })).getAttribute('href')).toContain('#L4');
  fireEvent.click(screen.getByRole('button', { name: 'Open GitHub settings' }));
  expect(openSettings).toHaveBeenCalledWith('github');
});
it('offers to turn an AI on when there is none, and then answers', async () => {
  explain.mockRejectedValueOnce({ response: { status: 400, data: { detail: 'No LLM API key configured. Add one in Settings' } } }).mockResolvedValueOnce({ answer: 'A typo.', tools_used: [] });
  show();
  await screen.findByText(/This needs an AI/);
  fireEvent.click(await screen.findByRole('button', { name: 'Use Claude Code' }));
  await screen.findByText('A typo.');
});
it('keeps a question that could not be answered', async () => {
  explain.mockResolvedValueOnce({ answer: 'Fine.', tools_used: [] }).mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ answer: 'Twice.', tools_used: [] });
  show();
  await screen.findByText('Fine.');
  fireEvent.change(screen.getByLabelText('Ask about this run'), { target: { value: 'How often?' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.getByText('Twice.')).toBeTruthy());
  expect(screen.getAllByText('How often?')).toHaveLength(1);
});
