// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const read = vi.fn();
const list = vi.fn();
vi.mock('@/services/api', () => ({
  skillsApi: { list: () => list(), read: (p: string) => read(p) },
  aiApi: { providers: () => Promise.resolve({ claude_code_signed_in: true }) },
  claudeTasksApi: { connectors: () => Promise.resolve([]) },
}));
vi.mock('./PathPickerButton', () => ({ PathPickerButton: () => null }));
import { SkillDialog } from './SkillDialog';

afterEach(() => { cleanup(); vi.clearAllMocks(); });
const show = () => {
  const onReady = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}><SkillDialog onClose={() => {}} onReady={onReady} /></QueryClientProvider>);
  return onReady;
};
const SKILL = { name: 'Reply to reviews', description: 'Answers reviews.', prompt: 'Read rules.md.', folder: 'C:/skills/reply', files: ['rules.md'] };

it('opens a skill Claude already has, and hands it on to be set up', async () => {
  list.mockResolvedValue([{ name: 'Reply to reviews', description: 'Answers reviews.', folder: 'C:/skills/reply', files: 1 }]);
  read.mockResolvedValue(SKILL);
  const onReady = show();
  fireEvent.click(await screen.findByRole('button', { name: /Reply to reviews/ }));
  expect(await screen.findByText('rules.md')).toBeTruthy();
  expect(read).toHaveBeenCalledWith('C:/skills/reply');
  const go = screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement;
  await waitFor(() => expect(go.disabled).toBe(false));
  fireEvent.click(go);
  expect(onReady.mock.calls[0][0].name).toBe('reply_to_reviews');
});

it('says why a place could not be opened', async () => {
  list.mockResolvedValue([]);
  read.mockRejectedValue({ response: { data: { detail: 'There is no SKILL.md there.' } } });
  show();
  fireEvent.change(screen.getByLabelText('Where the skill is'), { target: { value: 'C:/nothing' } });
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect((await screen.findByRole('alert')).textContent).toBe('There is no SKILL.md there.');
});

it('waits for a name and instructions when they are pasted', async () => {
  list.mockResolvedValue([]);
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Paste its instructions' }));
  const go = screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement;
  expect(go.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Sort orders' } });
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Sort them.' } });
  await waitFor(() => expect(go.disabled).toBe(false));
});
