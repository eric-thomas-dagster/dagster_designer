// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { assetsApi, projectsApi, watchApi } from '@/services/api';
import { AddMonitorDialog } from './AddMonitorDialog';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function open(live: boolean) {
  useProjectStore.setState({ currentProject: { id: 'p', is_dagster_plus: live, components: [], graph: { nodes: ['orders', 'raw/people'].map((k) => ({ id: k, node_kind: 'asset', data: { asset_key: k, code_location: 'shop' } })), edges: [] } } as any });
  vi.spyOn(watchApi, 'databases').mockResolvedValue({ databases: [] } as any);
  vi.spyOn(projectsApi, 'listDbtProjects').mockResolvedValue({ projects: [] });
  vi.spyOn(projectsApi, 'listMonitors').mockResolvedValue({ monitors: [] } as any);
  vi.spyOn(projectsApi, 'assetColumns').mockResolvedValue(['id', 'total']);
  vi.spyOn(assetsApi, 'knownSchemas').mockResolvedValue({});
  const add = vi.spyOn(projectsApi, 'addMonitor').mockReturnValue(new Promise(() => {}));
  render(<QueryClientProvider client={new QueryClient()}><AddMonitorDialog open onOpenChange={() => {}} projectId="p" /></QueryClientProvider>);
  return add;
}
const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));

it('a check is filled in with fields and a column list, found by typing a part of the name', async () => {
  const add = open(true);
  const late = vi.fn();
  window.addEventListener('designer:new-late-rule', late, { once: true });
  fireEvent.click(screen.getByText('How recent it is')); // a late-data rule there, with its own form
  expect(late).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Columns changed')).toBeNull(); // the library has no step for it
  fireEvent.click(screen.getByText('Total of a column'));
  next();
  await screen.findByRole('option', { name: 'orders' });
  fireEvent.change(screen.getByPlaceholderText('Search 2 by name'), { target: { value: 'peop' } });
  expect(screen.queryByRole('option', { name: 'orders' })).toBeNull();
  fireEvent.click(screen.getByRole('option', { name: 'raw/people' }));
  next();
  await waitFor(() => screen.getByRole('option', { name: 'total' }));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'total' } });
  fireEvent.change(screen.getByLabelText('Lowest total'), { target: { value: '10' } });
  next();
  fireEvent.click(screen.getByRole('button', { name: 'Create monitor' }));
  expect(add.mock.calls[0][1]).toMatchObject({ target_asset_key: 'raw/people', check_kind: 'sum_check', params_json: { column: 'total', min_sum: 10 } });
  expect(add.mock.calls[0][1].params_json).toMatchObject({ max_sum: undefined });
});

it('nothing filled in is said before it is sent', async () => {
  const add = open(true);
  next();
  fireEvent.click(await screen.findByRole('option', { name: 'orders' }));
  next(); next();
  expect(screen.queryByRole('button', { name: 'Create monitor' })).toBeNull();
  expect(screen.getByLabelText('Fewest rows')).toBeTruthy(); // stays where it is missing
  fireEvent.change(screen.getByLabelText('Fewest rows'), { target: { value: '1' } });
  next();
  expect(screen.getByRole('button', { name: 'Create monitor' })).toBeTruthy();
  expect(add).not.toHaveBeenCalled();
});
