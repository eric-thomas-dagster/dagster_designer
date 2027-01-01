// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), make: vi.fn(), save: vi.fn(), addFile: vi.fn(), removeFile: vi.fn(), newer: vi.fn(), fileUrl: (_p: string, _s: string, n: string) => `/files/${n}` }));
vi.mock('@/services/api', async (original) => ({ ...(await original<object>()), brandingApi: api }));
vi.mock('@/hooks/useProject', () => ({ useProjectStore: () => ({ currentProject: { id: 'p', updated_at: '1' }, loadProject: vi.fn() }) }));
import { BrandingPage } from './BrandingPage';

const state = (settings: object | null) => ({ ready: true, needs: '0.10.349', steps: [], brandings: settings ? [{ step: 'branding', key: 'branding', settings, files: [], fonts: { 'Kiln.ttf': 'Kiln' }, source: null }] : [] });
const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><BrandingPage /></QueryClientProvider>);
beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

it('sets up a branding with one click', async () => {
  api.get.mockResolvedValue(state(null));
  api.make.mockResolvedValue(state({ accent_color: '#4136d1' }));
  show();
  fireEvent.click(await screen.findByText('Set up branding'));
  await waitFor(() => expect(api.make).toHaveBeenCalledWith('p', { accent_color: '#4136d1' }));
  expect(await screen.findByText('Look')).toBeTruthy();
});

it('saves what was changed and keeps the files', async () => {
  const settings = { company_name: 'Kiln', accent_color: '#b4532a', font_family: 'Kiln', font_files: ['branding/Kiln.ttf'] };
  api.get.mockResolvedValue(state(settings));
  api.save.mockResolvedValue(state({ ...settings, company_name: 'Quiet Kiln' }));
  show();
  const name = await screen.findByLabelText('Company name');
  expect((screen.getByText('Save') as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/carry Kiln with them/)).toBeTruthy();
  fireEvent.change(name, { target: { value: 'Quiet Kiln' } });
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(api.save).toHaveBeenCalledWith('p', 'branding', { ...settings, company_name: 'Quiet Kiln' }));
});
