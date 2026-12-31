// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { envVarsApi, type KeyToBring } from '@/services/api';
import { BringKeysDialog } from './BringKeysDialog';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const key = (name: string, more: Partial<KeyToBring> = {}): KeyToBring => ({ name, here: 'no', for_local: false, used: false, can_view: true, ...more });
const open = (keys: KeyToBring[]) => {
  vi.spyOn(envVarsApi, 'toBring').mockResolvedValue(keys);
  const bring = vi.spyOn(envVarsApi, 'bring').mockImplementation(async (_p, _d, names) => names);
  const onCopied = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}><BringKeysDialog projectId="p" deployments={['prod']} first="prod" onClose={vi.fn()} onCopied={onCopied} /></QueryClientProvider>);
  return { bring, onCopied };
};
const box = (name: RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement;

it('starts with what the project uses, and replaces one that is here only when ticked', async () => {
  const { bring, onCopied } = open([key('A_KEY', { used: true }), key('B_URL'), key('C_KEY', { here: 'same' }), key('D_KEY', { here: 'other', used: true }), key('E_KEY', { can_view: false })]);
  await screen.findByText('A_KEY');
  expect([/A_KEY/, /B_URL/, /C_KEY/, /D_KEY/, /E_KEY/].map((n) => box(n).checked)).toEqual([true, false, false, false, false]);
  expect([box(/C_KEY/).disabled, box(/D_KEY/).disabled, box(/E_KEY/).disabled]).toEqual([true, false, true]);
  fireEvent.click(box(/All that/));
  expect(box(/D_KEY/).checked).toBe(false);
  fireEvent.click(box(/D_KEY/));
  fireEvent.click(screen.getByRole('button', { name: 'Copy 3 keys' }));
  await waitFor(() => expect(bring).toHaveBeenCalledWith('p', 'prod', ['A_KEY', 'B_URL', 'D_KEY']));
  await waitFor(() => expect(onCopied).toHaveBeenCalled());
});

it('says where a sandbox’s keys go', async () => {
  vi.spyOn(envVarsApi, 'toBring').mockResolvedValue([key('A_KEY')]);
  render(<QueryClientProvider client={new QueryClient()}><BringKeysDialog sandbox projectId="p" deployments={['prod']} first="prod" onClose={vi.fn()} onCopied={vi.fn()} /></QueryClientProvider>);
  expect(await screen.findByText(/They come from prod, stay on this computer, and the sandbox restarts/)).toBeTruthy();
  expect((await screen.findByRole('checkbox', { name: /A_KEY/ }) as HTMLInputElement).checked).toBe(false);
});

it('offers all for a new project that uses none yet', async () => {
  open([key('A_KEY'), key('B_URL')]);
  expect(await screen.findByRole('button', { name: 'Copy 2 keys' })).toBeTruthy();
  fireEvent.click(box(/All that/));
  expect((screen.getByRole('button', { name: 'Copy' }) as HTMLButtonElement).disabled).toBe(true);
});
