// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useProjectStore } from '@/hooks/useProject';
import { dagsterUIApi } from '@/services/api';
import { StillRunningNotice, whyRunning } from './StillRunning';

vi.mock('./Notifications', () => ({ confirmDialog: vi.fn(async () => true), notify: { error: vi.fn() } }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('says why in words', () => {
  expect(whyRunning({ project_id: 'a', busy: true, schedules: ['x'], triggers: ['y', 'z'] })).toBe('a run is going, 1 schedule and 2 triggers on');
});

it('says what is on screen, names the others that still run, and stops one', async () => {
  useProjectStore.setState({ currentProject: { id: 'b' }, projects: [{ id: 'a', name: 'Shop' }] } as any);
  const ask = vi.spyOn(dagsterUIApi, 'stillRunning').mockResolvedValue([{ project_id: 'a', busy: false, schedules: [], triggers: ['y'] }]);
  const stop = vi.spyOn(dagsterUIApi, 'stop').mockResolvedValue({ message: '', pid: 1 });
  render(<QueryClientProvider client={new QueryClient()}><StillRunningNotice alone /></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Stop Shop' }));
  expect(ask).toHaveBeenCalledWith('b');
  await waitFor(() => expect(screen.queryByText(/Still running/)).toBeNull());
  expect(stop).toHaveBeenCalledWith('a');
});
