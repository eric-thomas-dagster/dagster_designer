// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const filesApi = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn(), write: vi.fn() }));
const notify = vi.hoisted(() => ({ problem: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('@/services/api', async (real) => ({ ...(await real<object>()), filesApi }));
vi.mock('./Notifications', () => ({ notify, confirmDialog: async () => true }));
vi.mock('./Terminal', () => ({ Terminal: () => null }));
vi.mock('./DagsterExpertPanel', () => ({ DagsterExpertPanel: () => null }));
vi.mock('@monaco-editor/react', () => ({ default: ({ value, onChange }: any) => <textarea aria-label="code" value={value} onChange={(e) => onChange(e.target.value)} />, loader: { config: () => {} } }));
import { hasUnsavedChanges } from '@/hooks/useUnsavedChanges';
import { CodeEditor } from './CodeEditor';

const show = (projectId: string, file?: string) => render(<QueryClientProvider client={new QueryClient()}><CodeEditor projectId={projectId} fileToOpen={file} /></QueryClientProvider>);
const code = () => screen.findByLabelText('code') as Promise<HTMLTextAreaElement>;
const save = () => screen.getByRole('button', { name: 'Save' });

beforeEach(() => { filesApi.list.mockResolvedValue({ tree: { children: [] } }); filesApi.read.mockResolvedValue({ content: 'a = 1', is_binary: false }); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('still has what was typed after a look at another page, and not in another project', async () => {
  const { unmount } = show('p', 'a.py');
  fireEvent.change(await code(), { target: { value: 'a = 2' } });
  unmount();
  expect(hasUnsavedChanges()).toBe(true);
  show('q');
  expect(screen.queryByLabelText('code')).toBeNull();
  cleanup();
  show('p');
  expect((await code()).value).toBe('a = 2');
});

it('says when a file could not be saved', async () => {
  filesApi.write.mockRejectedValue(new Error('Network Error'));
  show('p2', 'a.py');
  fireEvent.change(await code(), { target: { value: 'a = 2' } });
  fireEvent.click(save());
  await waitFor(() => expect(notify.problem).toHaveBeenCalledWith(expect.anything(), { title: 'Could not save a.py' }));
});

it('knows that what was typed during a save is not saved', async () => {
  let done!: (v: unknown) => void;
  filesApi.write.mockReturnValue(new Promise((r) => { done = r; }));
  show('p3', 'a.py');
  fireEvent.change(await code(), { target: { value: 'a = 2' } });
  fireEvent.click(save());
  await waitFor(() => expect(filesApi.write).toHaveBeenCalled());
  fireEvent.change(await code(), { target: { value: 'a = 23' } });
  done({});
  await waitFor(() => expect((save() as HTMLButtonElement).disabled).toBe(false));
});
