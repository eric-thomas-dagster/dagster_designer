// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { AddDataDialog } from './AddDataDialog';

const installs: Record<string, (r: Response) => void> = {};
vi.mock('@/lib/installViaCli', () => ({ packagesPending: () => false, packagesReady: async () => {}, sayNotAdded: () => {}, installViaCli: (id: string) => new Promise((done) => { installs[id] = done; }) }));
const done = (id: string) => act(async () => { installs[id](new Response(JSON.stringify({ component_type: `lib.${id}` }))); });

beforeEach(() => {
  useProjectStore.setState({ currentProject: { id: 'p', name: 'Shop' } as any });
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ components: [
    { id: 'file_ingestion', name: 'File', category: 'ingestion', description: 'a' },
    { id: 'postgres_ingestion', name: 'Postgres', category: 'ingestion', description: 'b' },
  ] })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function show(onSourcePicked: (t: string) => void) {
  render(<QueryClientProvider client={new QueryClient()}><AddDataDialog open onOpenChange={() => {}} onSourcePicked={onSourcePicked} pick="file_ingestion" /></QueryClientProvider>);
}

it('says what comes next in place of the list, and opens the form', async () => {
  const picked = vi.fn();
  show(picked);
  expect(await screen.findByText('Next, choose your file')).toBeTruthy();
  await waitFor(() => expect(installs.file_ingestion).toBeTruthy());
  expect(screen.queryByText('Postgres')).toBeNull();
  await done('file_ingestion');
  await waitFor(() => expect(picked).toHaveBeenCalledWith('lib.file_ingestion', undefined));
});

it('picking something else opens only that one', async () => {
  const picked = vi.fn();
  show(picked);
  await waitFor(() => expect(installs.file_ingestion).toBeTruthy());
  fireEvent.click(await screen.findByText('Pick something else'));
  fireEvent.click(await screen.findByText('Postgres'));
  await waitFor(() => expect(installs.postgres_ingestion).toBeTruthy());
  await done('file_ingestion');
  expect(picked).not.toHaveBeenCalled();
  await done('postgres_ingestion');
  await waitFor(() => expect(picked).toHaveBeenCalledTimes(1));
  expect(picked.mock.calls[0][0]).toBe('lib.postgres_ingestion');
});
