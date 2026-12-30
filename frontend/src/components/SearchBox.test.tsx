// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Sun } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { takeAskAi } from '@/lib/askAi';
import { assetsApi, primitivesApi, projectsApi, runsApi } from '@/services/api';
import { SearchBox } from './SearchBox';

const close = vi.fn(), go = vi.fn(), onMap = vi.fn(), act = vi.fn();
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(assetsApi, 'knownSchemas').mockResolvedValue({});
  vi.spyOn(runsApi, 'query').mockResolvedValue({ runs: [] } as any);
  vi.spyOn(projectsApi, 'listMonitors').mockResolvedValue({ monitors: [] } as any);
  vi.spyOn(primitivesApi, 'listAll').mockResolvedValue({ primitives: { schedules: [], jobs: [], sensors: [], asset_checks: [] } } as any);
  useProjectStore.setState({ currentProject: { id: 'p', name: 'Shop', components: [], graph: { nodes: [{ id: 'orders', data: { asset_key: 'orders', io_output_columns: [{ name: 'euros' }] } }], edges: [] } } as any, projects: [] });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SearchBox onClose={close} pages={[{ value: 'home', label: 'Today', icon: Sun }]} go={go} onMap={onMap} act={act} /></QueryClientProvider>);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); });
const box = () => screen.getByRole('combobox');

it('opens what is chosen with the keyboard', () => {
  fireEvent.change(box(), { target: { value: 'euros' } });
  expect(screen.getByText('has the column euros')).toBeTruthy();
  fireEvent.keyDown(box(), { key: 'Enter' });
  expect(close).toHaveBeenCalled();
  expect(onMap).toHaveBeenCalledWith(['orders']);
});

it('goes to a page', () => {
  fireEvent.change(box(), { target: { value: 'today' } });
  fireEvent.keyDown(box(), { key: 'Enter' });
  expect(go).toHaveBeenCalledWith('home');
});

it('hands what it can’t find to Dagster AI', () => {
  fireEvent.change(box(), { target: { value: 'total sales by month' } });
  expect(screen.getByText('Nothing here is called that.')).toBeTruthy();
  fireEvent.keyDown(box(), { key: 'Enter' });
  expect(takeAskAi()).toBe('total sales by month');
});
