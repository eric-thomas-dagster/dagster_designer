// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { LiveAgent } from '@/lib/liveAgent';
import { componentsApi } from '@/services/api';
import { IngestionWizard } from './IngestionWizard';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const deployed = {
  type: 'dagster_community_components.FileIngestionComponent', name: 'File', module: '', description: '', category: 'ingestion', attributes: {},
  schema: { type: 'object', required: ['asset_name'], properties: {
    asset_name: { type: 'string' },
    file_path: { type: 'string', description: 'Path to the CSV file to ingest — a local path, fsspec URI' },
    bucket_resource_key: { type: 'string', 'x-dagster-resource-type': ['S3Resource'] },
    azure_account_name_env_var: { type: 'string', description: 'Only used when file_path is an abfs:// address in Azure.' },
  } },
} as any;

it('asks a project on Dagster+ for a file the same way, and saves it without installing anything', async () => {
  const asked = vi.spyOn(componentsApi, 'get');
  const saved = vi.fn();
  useProjectStore.setState({ currentProject: { id: 'p', is_dagster_plus: true, components: [], graph: { nodes: [], edges: [] } } as any });
  render(<QueryClientProvider client={new QueryClient()}><LiveAgent.Provider value="shop">
    <IngestionWizard componentType={deployed.type} deployed={deployed} onClose={() => {}} onSave={saved} onUseFullForm={() => {}} />
  </LiveAgent.Provider></QueryClientProvider>);
  const file = screen.getAllByRole<HTMLInputElement>('textbox')[0];
  expect(screen.getByText(/or a file in the project/)).toBeTruthy();
  expect(screen.queryByText(/Azure/)).toBeNull();
  expect(screen.queryByText('Cloud storage connection')).toBeNull(); // only for a file that is in one
  fireEvent.change(file, { target: { value: 's3://shop/suppliers.csv' } });
  expect(screen.getByText('Cloud storage connection')).toBeTruthy();
  expect(screen.queryByText('Browse…')).toBeNull();
  fireEvent.change(file, { target: { value: 'https://example.com/suppliers.csv' } });
  fireEvent.click(screen.getByRole('button', { name: /Next/ }));
  fireEvent.click(screen.getByRole('button', { name: /Save as a draft/ }));
  await waitFor(() => expect(saved).toHaveBeenCalled());
  expect(saved.mock.calls[0][0].attributes).toEqual({ asset_name: 'suppliers', file_path: 'https://example.com/suppliers.csv' });
  expect(asked).not.toHaveBeenCalled();
});
