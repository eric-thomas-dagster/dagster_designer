// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SavedKeyField } from './SavedKeyField';

const h = vi.hoisted(() => ({ keys: [] as Array<{ name: string; filled_in: boolean }>, keep: vi.fn() }));
vi.mock('./KeyFromPlus', () => ({ KeyFromPlus: () => null, usePlusKeys: () => [] })); // has its own tests
vi.mock('@/services/api', () => ({ connectionsApi: { keys: async () => ({ keys: h.keys }), keepKey: h.keep } }));

const show = (onChange = vi.fn(), value = '', oneService = false) => {
  render(<QueryClientProvider client={new QueryClient()}><SavedKeyField oneService={oneService} projectId="p" componentType="salesforce_ingestion" field="password_env_var" value={value} onChange={onChange} /></QueryClientProvider>);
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

  it('doesn’t offer another service’s key unless asked to', async () => {
    h.keys = [{ name: 'STRIPE_API_KEY', filled_in: true }];
    show(undefined, '', true);
    await screen.findByPlaceholderText('Paste it here');
    fireEvent.click(screen.getByText('Use a saved key'));
    expect(screen.getByText('STRIPE_API_KEY')).toBeTruthy();
  });

  it('offers the saved ones when there are any', async () => {
    h.keys = [{ name: 'SHOP_KEY', filled_in: true }];
    show();
    expect(await screen.findByText('SHOP_KEY')).toBeTruthy();
    expect(screen.queryByPlaceholderText('Paste it here')).toBeNull();
  });
});

it('lets Save wait for a key that was just pasted', async () => {
  h.keys = [];
  let kept: (v: { name: string }) => void = () => {};
  h.keep.mockReset().mockImplementation(() => new Promise((r) => { kept = r; }));
  const saved: string[] = [];
  function Step() {
    const [name, setName] = useState('');
    return <><SavedKeyField projectId="p" componentType="acme" field="api_key" value={name} onChange={setName} /><button onClick={() => saved.push(name)}>Save</button></>;
  }
  render(<QueryClientProvider client={new QueryClient()}><Step /></QueryClientProvider>);
  const box = await screen.findByLabelText('New key');
  fireEvent.change(box, { target: { value: 'k' } });
  const button = screen.getByRole('button', { name: 'Save' });
  fireEvent.blur(box, { relatedTarget: button });
  fireEvent.click(button);
  expect(saved).toEqual([]);
  kept({ name: 'ACME_API_KEY' });
  await waitFor(() => expect(saved).toEqual(['ACME_API_KEY']));
  fireEvent.click(button);
  expect(saved).toHaveLength(2);
});
