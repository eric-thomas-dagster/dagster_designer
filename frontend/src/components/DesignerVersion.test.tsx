// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('../services/tauri', () => ({ isTauri: true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
import { DesignerUpdateButton, NewerDesignerNotice, isNewerVersion } from './DesignerVersion';

const show = (answer: object, what: ReactElement) => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => answer })));
  render(<QueryClientProvider client={new QueryClient()}>{what}</QueryClientProvider>);
};
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test('versions are compared by number', () => {
  expect(isNewerVersion('0.1.140', '0.1.99')).toBe(true);
  expect(isNewerVersion('0.1.99', '0.1.140')).toBe(false);
  expect(isNewerVersion('0.1.99', '0.1.99')).toBe(false);
  expect(isNewerVersion(null, '0.1.99')).toBe(false);
});

test('a newer Designer can be installed from next to the version', async () => {
  show({ version: '0.1.99', latest: '0.1.140', update: true }, <DesignerUpdateButton />);
  fireEvent.click(await screen.findByRole('button', { name: 'Update Designer' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('check_for_updates'));
});

test('a project from a newer Designer says so until it is closed', async () => {
  show({ version: '0.1.99', latest: null, update: false }, <><NewerDesignerNotice projectId="p" savedWith="0.1.140" /><NewerDesignerNotice projectId="q" savedWith="0.1.98" /></>);
  expect((await screen.findAllByRole('status')).map((n) => n.textContent)).toEqual([expect.stringContaining('last saved with Designer 0.1.140, and you have 0.1.99')]);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('status')).toBeNull();
});
