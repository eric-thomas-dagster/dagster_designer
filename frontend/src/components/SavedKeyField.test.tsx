// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SavedKeyField } from './SavedKeyField';

const h = vi.hoisted(() => ({ keys: [] as Array<{ name: string; filled_in: boolean }>, keep: vi.fn() }));
vi.mock('@/services/api', () => ({ connectionsApi: { keys: async () => ({ keys: h.keys }), keepKey: h.keep } }));

const show = (onChange = vi.fn(), value = '') => {
  render(<QueryClientProvider client={new QueryClient()}><SavedKeyField projectId="p" componentType="salesforce_ingestion" field="password_env_var" value={value} onChange={onChange} /></QueryClientProvider>);
  return onChange;
};

describe('a key field', () => {
  beforeEach(() => { h.keys = []; h.keep.mockReset().mockResolvedValue({ name: 'SALESFORCE_PASSWORD' }); });
  afterEach(cleanup);

  it('shows the box to paste into when no key is saved yet, and keeps what was pasted on leaving it', async () => {
    const chosen = show();
    const box = await screen.findByPlaceholderText('Paste it here');
    fireEvent.change(box, { target: { value: 'made-up' } });
    fireEvent.blur(box);
    await waitFor(() => expect(chosen).toHaveBeenCalledWith('SALESFORCE_PASSWORD'));
    expect(h.keep).toHaveBeenCalledTimes(1);
  });

  it('doesn’t save an empty box', async () => {
    show();
    fireEvent.blur(await screen.findByPlaceholderText('Paste it here'));
    expect(h.keep).not.toHaveBeenCalled();
  });

  it('offers the saved ones when there are any', async () => {
    h.keys = [{ name: 'SHOP_KEY', filled_in: true }];
    show();
    expect(await screen.findByText('SHOP_KEY')).toBeTruthy();
    expect(screen.queryByPlaceholderText('Paste it here')).toBeNull();
  });
});
