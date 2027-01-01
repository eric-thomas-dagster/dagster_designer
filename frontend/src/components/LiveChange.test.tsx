// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ settings: vi.fn(), remove: vi.fn(), type: vi.fn(), confirm: vi.fn() }));
vi.mock('@/services/api', async (real) => ({ ...(await real<object>()), connectionsApi: { liveSettings: api.settings, removeLive: api.remove }, authoredApi: { libraryType: api.type } }));
vi.mock('./Notifications', async (real) => ({ ...(await real<object>()), confirmDialog: api.confirm }));
import { EDIT_LIVE_EVENT, LiveChange } from './LiveChange';
import { formFor } from '@/lib/liveChange';

const now = { component: null, type: 'shop.Load', attributes: { asset_name: 'orders', rows: 5, tags: ['a'] }, url: '', repository: 'me/shop', used_by: ['totals'], together: true, path: 'src/shop/defs/load_all/defs.yaml' };
const thing = { code_location: 'shop', name: 'orders', kind: 'asset', asset: undefined };
beforeEach(() => { Object.values(api).forEach((f) => f.mockReset()); api.settings.mockResolvedValue(now); });
afterEach(cleanup);
const show = (location = 'shop') => render(<LiveChange projectId="p" location={location} name="orders" kind="asset" />);

it('opens a form with what it has now, also for a step of their own', async () => {
  const opened = vi.fn();
  window.addEventListener(EDIT_LIVE_EVENT, opened, { once: true });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Edit orders' }));
  await waitFor(() => expect(opened).toHaveBeenCalled());
  expect(opened.mock.calls[0][0].detail).toMatchObject({ componentType: 'shop.Load', changes: 'orders', live: thing, initialAttributes: now.attributes, target: 'cloud_draft' });
  expect(api.type).not.toHaveBeenCalled();
  expect(formFor(now.attributes).properties).toEqual({ asset_name: { type: 'string', title: 'Asset name' }, rows: { type: 'integer', title: 'Rows' }, tags: { type: 'array', title: 'Tags', items: { type: 'string' } } });
});

it('says who uses it before it is taken out, and does nothing on no', async () => {
  show();
  const remove = screen.getByRole('button', { name: 'Remove orders' });
  api.confirm.mockResolvedValueOnce(false);
  fireEvent.click(remove);
  await waitFor(() => expect(api.confirm).toHaveBeenCalled());
  expect(api.confirm.mock.calls[0][0]).toMatch(/Still used by totals[^]*Everything else that load_all sets up/);
  await waitFor(() => expect((remove as HTMLButtonElement).disabled).toBe(false));
  expect(api.remove).not.toHaveBeenCalled();
  api.confirm.mockResolvedValueOnce(true);
  fireEvent.click(remove);
  await waitFor(() => expect(api.remove).toHaveBeenCalledWith('p', thing));
});

it('says where to change what is written in Python', async () => {
  api.settings.mockRejectedValue({ response: { data: { detail: "It's written in Python. Change it there: https://github.com/me/shop" } } });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Edit orders' }));
  expect((await screen.findByRole('link', { name: 'me/shop' })).getAttribute('href')).toBe('https://github.com/me/shop');
});

it('leaves the sandbox alone', () => {
  const { container } = show('__sandbox__');
  expect(container.innerHTML).toBe('');
});
