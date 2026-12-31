// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ setAssetFieldOverrides: vi.fn(), update: vi.fn(), validate: vi.fn(), get: vi.fn() }));
vi.mock('./Launchpad', () => ({ Launchpad: () => null }));
vi.mock('@/services/api', async (real) => {
  const all = await real<Record<string, any>>();
  return { ...all, projectsApi: { ...all.projectsApi, ...api }, assetsApi: { ...all.assetsApi, knownSchemas: async () => ({}) }, partitionsApi: { ...all.partitionsApi, getPartitionInfo: async () => ({ is_partitioned: false }) }, primitivesApi: { ...all.primitivesApi, listAll: async () => ({ primitives: {} }) } };
});
import { useProjectStore } from '@/hooks/useProject';
import { PropertyPanel } from './PropertyPanel';

const node = (id: string) => ({ id, type: 'asset', node_kind: 'asset', position: { x: 0, y: 0 }, data: { label: id, asset_key: id, description: `About ${id}` } });
const project = { id: 'p', name: 'P', components: [], graph: { edges: [], nodes: [node('orders'), node('customers')] } } as any;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const panel = (id: string) => <QueryClientProvider client={client}><PropertyPanel nodeId={id} /></QueryClientProvider>;
const box = () => screen.getByPlaceholderText(/What is this step for|Add a description|^Made from /) as HTMLTextAreaElement;

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  useProjectStore.setState({ currentProject: project, loadProject: async () => {} });
  api.update.mockResolvedValue(project); api.validate.mockResolvedValue({ valid: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('keeps what was typed for one step away from the next, and there for when it is picked again', async () => {
  const { rerender } = render(panel('orders'));
  fireEvent.change(box(), { target: { value: 'One row per order' } });
  rerender(panel('customers'));
  await waitFor(() => expect(box().value).toBe('About customers'));
  expect(screen.queryByText('Unsaved changes')).toBeNull();
  rerender(panel('orders'));
  await waitFor(() => expect(box().value).toBe('One row per order'));
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  await waitFor(() => expect(box().value).toBe('About orders'));
});

it('keeps what was typed when it could not be saved', async () => {
  api.setAssetFieldOverrides.mockRejectedValue(new Error('Network Error'));
  render(panel('orders'));
  fireEvent.change(box(), { target: { value: 'One row per order' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText(/weren't saved/);
  expect(box().value).toBe('One row per order');
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeTruthy();
});
