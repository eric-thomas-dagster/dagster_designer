// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { assetsApi } from '@/services/api';
import { LiveRows } from './LiveRows';

afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });
const show = (onRows = vi.fn()) => { render(<QueryClientProvider client={new QueryClient()}><LiveRows projectId="p" table="sales.orders" onRows={onRows} /></QueryClientProvider>); return onRows; };

it('asks which database when there are several, and only then reads', async () => {
  vi.spyOn(assetsApi, 'liveRowsKeys').mockResolvedValue(['A_DB', 'B_DB']);
  const rows = { success: true, data: [] } as any;
  const read = vi.spyOn(assetsApi, 'liveRows').mockResolvedValue(rows);
  const onRows = show();
  const button = (await screen.findByText('Show the first 100 rows')) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Database to read it from'), { target: { value: 'B_DB' } });
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(onRows).toHaveBeenCalledWith(rows));
  expect(read).toHaveBeenCalledWith('p', 'sales.orders', 'B_DB');
});

it('offers to copy a key when there is none', async () => {
  vi.spyOn(assetsApi, 'liveRowsKeys').mockResolvedValue([]);
  show();
  expect(await screen.findByText('Copy a key')).toBeTruthy();
});
