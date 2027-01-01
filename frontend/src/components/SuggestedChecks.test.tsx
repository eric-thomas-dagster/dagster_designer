// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { assetsApi, projectsApi } from '@/services/api';
import { AddMonitorDialog } from './AddMonitorDialog';
import { AutoCoverageModal } from './AssetDetailPage';

const project = { id: 'p', name: 'P', components: [], graph: { edges: [], nodes: [{ id: 'customers', type: 'asset', node_kind: 'asset', position: { x: 0, y: 0 }, data: { label: 'customers', asset_key: 'customers' } }] } } as any;
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('reads the project again after adding checks, so that they show', async () => {
  const order: string[] = [];
  useProjectStore.setState({ currentProject: project, loadProject: vi.fn(async () => { order.push('load'); }) as any });
  vi.spyOn(assetsApi, 'coverageSuggest').mockResolvedValue({ asset_key: 'customers', suggestions: [{ name: 'customers_enough_rows', check_kind: 'row_count', title: 'Has at least 31 rows', confidence: 'high' }] } as any);
  vi.spyOn(assetsApi, 'coverageApply').mockResolvedValue({ applied: 1, failed: [] } as any);
  vi.spyOn(projectsApi, 'validate').mockResolvedValue({ valid: true } as any);
  vi.spyOn(projectsApi, 'regenerateAssets').mockImplementation(async () => { order.push('read'); return project; });
  render(<AutoCoverageModal assetKey="customers" onClose={() => {}} onAdded={() => order.push('added')} />);
  fireEvent.click(await screen.findByRole('button', { name: /Add 1 check/ }));
  await waitFor(() => expect(order).toEqual(['read', 'load', 'added']));
});

it('offers a table that has no check yet, and a name for the check', async () => {
  useProjectStore.setState({ currentProject: project });
  vi.spyOn(projectsApi, 'listDbtProjects').mockResolvedValue({ projects: [] } as any);
  vi.spyOn(projectsApi, 'listMonitors').mockResolvedValue({ monitors: [], stats: {} } as any);
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  render(<QueryClientProvider client={new QueryClient()}><AddMonitorDialog open onOpenChange={() => {}} projectId="p" onSaved={() => {}} /></QueryClientProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(await screen.findByRole('option', { name: 'customers' })).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'customers' } });
  for (let i = 0; i < 2; i++) fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect((screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement).value).toBe('customers_freshness');
  const add = vi.spyOn(projectsApi, 'addMonitor').mockReturnValue(new Promise(() => {}));
  fireEvent.change(screen.getByRole('combobox', { name: 'When it runs' }), { target: { value: 'own' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create monitor' }));
  expect(add.mock.calls[0][1]).toMatchObject({ schedule_cron: '0 6 * * *', check_kind: 'freshness' });
});
