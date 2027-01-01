// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const api = vi.hoisted(() => ({ mapIdeas: vi.fn(), removeUnusedStep: vi.fn() }));
const say = vi.hoisted(() => ({ confirmDialog: vi.fn(), notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/services/api', () => ({ assetsApi: api }));
vi.mock('./Notifications', () => say);
import { MapIdeas } from './MapIdeas';

const unused = { kind: 'unused', component: 'load_sales', step: 'refresh_sales_prep', index: 2 };
const twice = { kind: 'twice', component: 'a', step: 'a', index: 0, what: 'dbo.products', places: [{ component: 'a', step: 'a', index: 0 }, { component: 'b', step: 'read', index: 1 }] };
const slow = { kind: 'slow', step: 'shop__orders', run_id: 'r1', seconds: 480, total: 600 };
const onChanged = vi.fn();
const show = (canEdit = true) => render(<QueryClientProvider client={new QueryClient()}><MapIdeas projectId="p" version="1" canEdit={canEdit} onChanged={onChanged} /></QueryClientProvider>);

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });
afterEach(cleanup);

it('says each idea in words, and keeps a hidden one hidden', async () => {
  api.mapIdeas.mockResolvedValue([unused, twice, slow]);
  show();
  fireEvent.click(await screen.findByText('3 ideas'));
  expect(screen.getByText('Nothing uses the rows of Refresh sales prep')).toBeTruthy();
  expect(screen.getByText('Dbo.products is read twice')).toBeTruthy();
  expect(screen.getByText(/^8 minutes of the 10 minutes/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Hide: Orders takes most of the time'));
  cleanup(); show();
  expect(await screen.findByText('2 ideas')).toBeTruthy();
});

it('removes a step only after a yes', async () => {
  api.mapIdeas.mockResolvedValue([unused]);
  api.removeUnusedStep.mockResolvedValue({ id: 'p' });
  say.confirmDialog.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  show();
  fireEvent.click(await screen.findByText('1 idea'));
  fireEvent.click(screen.getByText('Remove it'));
  await waitFor(() => expect(say.confirmDialog).toHaveBeenCalledTimes(1));
  expect(api.removeUnusedStep).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Remove it'));
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ id: 'p' }));
  expect(api.removeUnusedStep).toHaveBeenCalledWith('p', 'load_sales', 'refresh_sales_prep');
});

it('is not there without ideas, and offers no removal where nothing can be edited', async () => {
  api.mapIdeas.mockResolvedValue([]);
  const { container } = show();
  await waitFor(() => expect(api.mapIdeas).toHaveBeenCalled());
  expect(container.textContent).toBe('');
  cleanup();
  api.mapIdeas.mockResolvedValue([unused]);
  show(false);
  fireEvent.click(await screen.findByText('1 idea'));
  expect(screen.queryByText('Remove it')).toBeNull();
});
