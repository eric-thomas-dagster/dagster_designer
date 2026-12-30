// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { AssetDetailPage } from './AssetDetailPage';

// Dagster+ gives a box on the map an id of its own, next to the asset's name.
const project = { id: 'p', name: 'P', is_dagster_plus: true, components: [], graph: { edges: [], nodes: [{ id: 'sales_orders', type: 'asset', node_kind: 'asset', position: { x: 0, y: 0 }, data: { label: 'orders', asset_key: 'sales/orders' } }] } } as any;
const show = (nodeId: string, onClose = () => {}) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AssetDetailPage nodeId={nodeId} onClose={onClose} backTo="Map" /></QueryClientProvider>);

beforeEach(() => { vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {}))); useProjectStore.setState({ currentProject: project }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('opens an asset by its name too', () => {
  show('sales/orders');
  expect(screen.getByRole('heading', { name: 'orders' })).toBeTruthy();
});
it('says so when the asset is gone, with a way back', () => {
  const back = vi.fn();
  show('old_orders', back);
  expect(screen.getByText(/isn't on this project's map/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Map' }));
  expect(back).toHaveBeenCalled();
});
