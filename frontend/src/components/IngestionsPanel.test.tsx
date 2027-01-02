// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import api, { assetsApi, partitionsApi, projectsApi } from '@/services/api';
import { classifyType, IngestionsPanel } from './IngestionsPanel';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('a source that was just run says so, without leaving the page', async () => {
  const component = { id: 'suppliers', component_type: 'dagster_community_components.FileIngestionComponent', label: 'suppliers', attributes: { asset_name: 'suppliers', file_path: 'data/suppliers.csv' }, is_asset_factory: true };
  useProjectStore.setState({ currentProject: { id: 'p', name: 'p', components: [component], graph: { nodes: [{ id: 'suppliers', node_kind: 'asset', position: { x: 0, y: 0 }, source_component: 'suppliers', data: { asset_key: 'suppliers', component_type: component.component_type } }], edges: [] } } as any });
  vi.spyOn(api, 'get').mockResolvedValue({ data: {} });
  vi.spyOn(api, 'post').mockResolvedValue({ data: {} });
  vi.spyOn(assetsApi, 'knownSchemas').mockResolvedValue({});
  const ran = { ts: new Date().toISOString(), type: 'materialize', asset_key: 'suppliers', status: 'success', duration_ms: 3100, rows: 12 };
  const history = vi.spyOn(assetsApi, 'ingestionHistory').mockResolvedValueOnce({ events: [] } as any).mockResolvedValue({ events: [ran] } as any);
  vi.spyOn(partitionsApi, 'isPartitioned').mockResolvedValue(false);
  const run = vi.spyOn(projectsApi, 'materialize').mockResolvedValue({ success: true } as any);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><IngestionsPanel onEditComponent={() => {}} {...({} as any)} /></QueryClientProvider>);
  await screen.findByText('never run');
  fireEvent.click(screen.getByTitle('Run it now'));
  await screen.findByText('Healthy', { selector: 'span' });
  expect(run).toHaveBeenCalledWith('p', ['suppliers']);
  expect(screen.queryByText('never run')).toBeNull();
  expect(history).toHaveBeenCalledTimes(2);
});

it('says what one on Dagster+ reads, from what Dagster knows about it', () => {
  const live = (label: string, kinds: string[], description = '') => classifyType('dagster_plus.cloud_source_ingest', label, { kinds, description });
  expect(live('pulse_pypi', ['postgres', 'python', 'rest_api'])).toBe('apis');
  expect(live('raw_games', ['snowflake'])).toBe('databases');
  expect(live('raw_orders', ['python'], 'CSV data from https://example.com/orders.csv')).toBe('files');
  expect(live('raw_tickets', ['python'])).toBe('other');
});
