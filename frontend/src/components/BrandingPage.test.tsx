// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), make: vi.fn(), save: vi.fn(), addFile: vi.fn(), removeFile: vi.fn(), newer: vi.fn(), bringSaved: vi.fn(), saveAs: vi.fn(), look: vi.fn(), bringFound: vi.fn(), newestFiles: vi.fn(), letGo: vi.fn(), follow: vi.fn(), bring: vi.fn(), send: vi.fn(), share: vi.fn(), fileUrl: (_p: string, _s: string, n: string) => `/files/${n}` }));
vi.mock('@/services/api', async (original) => ({ ...(await original<object>()), brandingApi: api }));
vi.mock('@/hooks/useProject', () => ({ useProjectStore: () => ({ currentProject: { id: 'p', updated_at: '1' }, loadProject: vi.fn() }) }));
import { BrandingPage } from './BrandingPage';

const state = (settings: object | null) => ({ ready: true, needs: '0.10.352', steps: [], brandings: settings ? [{ step: 'branding', key: 'branding', settings, files: [], fonts: { 'Kiln.ttf': 'Kiln' }, source: null }] : [] });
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

it('switches between kept brandings, asking before changes are lost', async () => {
  const kept = [{ name: 'Personal', company_name: 'Me', accent_color: '#1f6f8b' }, { name: 'Work', company_name: 'Kiln', accent_color: '#b4532a' }];
  const on = (name: string, settings: object) => { const s: any = state(settings); s.brandings[0].source = { saved: name }; return { ...s, saved: kept }; };
  api.newer.mockResolvedValue({ newer: false, changed_here: false });
  api.get.mockResolvedValue(on('Personal', { accent_color: '#1f6f8b', logo_path: 'branding/logo.png' }));
  api.bringSaved.mockRejectedValueOnce({ response: { data: { detail: { code: 'changed_here', message: 'Not saved anywhere else yet.' } } } })
    .mockResolvedValue(on('Work', { company_name: 'Kiln', accent_color: '#b4532a', footer: 'By hand', logo_path: 'branding/logo.png' }));
  show();
  const before = (await screen.findByAltText('Your logo') as HTMLImageElement).src;
  fireEvent.click(await screen.findByRole('button', { name: 'Work' }));
  fireEvent.click(await screen.findByText('Replace'));
  await waitFor(() => expect(api.bringSaved).toHaveBeenLastCalledWith('p', 'Work', true));
  await waitFor(() => expect((screen.getByLabelText('Company name') as HTMLInputElement).value).toBe('Kiln'));
  // Both call their logo logo.png: the browser has to ask for it again.
  expect((screen.getByAltText('Your logo') as HTMLImageElement).src).not.toBe(before);
  expect((screen.getByText('Save') as HTMLButtonElement).disabled).toBe(true);
});

it('brings in what was picked behind a link, and says what it could not', async () => {
  api.get.mockResolvedValue(state({ accent_color: '#b4532a' }));
  api.look.mockResolvedValue({ look: 'x', more: false, signed_in: false, items: [{ n: 0, name: 'Logo.png', label: 'Our logo', kind: 'logo' }, { n: 1, name: 'Deck.pptx', label: 'Deck', kind: 'powerpoint' }], skipped: [{ name: 'Guide', url: 'https://docs.google.com/document/d/1', why: 'No access' }] });
  api.bringFound.mockResolvedValue({ ...state({ accent_color: '#b4532a' }), brought: 1, failed: [] });
  show();
  fireEvent.change(await screen.findByLabelText('Link'), { target: { value: 'https://www.notion.so/x' } });
  fireEvent.click(screen.getByText("See what's there"));
  fireEvent.click(await screen.findByLabelText(/Our logo/));
  expect(screen.getByText('No access')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Use Our logo as'), { target: { value: 'picture' } });
  fireEvent.click(screen.getByText('Add this file'));
  await waitFor(() => expect(api.bringFound).toHaveBeenCalledWith('p', 'branding', 'x', { 0: 'picture' }, true));
});

it('keeps up with its repository when asked to', async () => {
  const from = (follows: boolean, settings: object) => { const s: any = state(settings); Object.assign(s.brandings[0], { source: { url: 'https://github.com/acme/brand.git' }, follows }); return s; };
  api.get.mockResolvedValue(from(false, { company_name: 'Kiln' }));
  api.newer.mockResolvedValue({ newer: true, changed_here: false });
  api.follow.mockResolvedValue(from(true, { company_name: 'Kiln' }));
  api.bring.mockResolvedValue(from(true, { company_name: 'Quiet Kiln' }));
  show();
  expect(await screen.findByText('A newer version is there.')).toBeTruthy();
  expect(api.bring).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText(/Keep it up to date/));
  await waitFor(() => expect(api.follow).toHaveBeenCalledWith('p', 'branding', true));
  await waitFor(() => expect((screen.getByLabelText('Company name') as HTMLInputElement).value).toBe('Quiet Kiln'));
  expect(api.bring).toHaveBeenCalledTimes(1);
});

it('keeps files from Notion up to date, and lets one go', async () => {
  const from = (links: object, name = 'Kiln') => state({ company_name: name, logo_path: 'branding/logo.png', file_links: links });
  const links = { 'branding/logo.png': 'https://www.notion.so/' + 'a'.repeat(32), 'branding/deck.pptx': 'https://docs.google.com/presentation/d/x' };
  api.get.mockResolvedValue(from(links));
  api.newestFiles.mockResolvedValue({ ...from(links, 'Kiln, new logo'), changed: ['logo.png'], failed: [{ name: 'deck.pptx', why: 'No access' }] });
  api.letGo.mockResolvedValue(from({ 'branding/logo.png': links['branding/logo.png'] }));
  show();
  expect(await screen.findByText('Kept up to date')).toBeTruthy();
  await waitFor(() => expect((screen.getByLabelText('Company name') as HTMLInputElement).value).toBe('Kiln, new logo'));
  expect(screen.getByText(/No access. Using the copy here./)).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Stop updating deck.pptx'));
  await waitFor(() => expect(api.letGo).toHaveBeenCalledWith('p', 'branding', 'deck.pptx'));
  await waitFor(() => expect(screen.queryByText('deck.pptx')).toBeNull());
});

it('offers the sign-ins a Notion page needs', async () => {
  api.get.mockResolvedValue(state({ company_name: 'Kiln' }));
  api.look.mockRejectedValueOnce({ response: { data: { detail: { code: 'notion', message: 'To read a Notion page, connect this project to Notion.' } } } });
  show();
  fireEvent.change(await screen.findByLabelText('Link'), { target: { value: 'https://notion.so/x' } });
  fireEvent.click(screen.getByText("See what's there"));
  expect(await screen.findByText('Sign in with Notion')).toBeTruthy();
  api.look.mockResolvedValueOnce({ look: 'x', items: [], skipped: [{ name: 'Deck', url: 'https://docs.google.com/presentation/d/x', why: 'No access' }], more: false, signed_in: false });
  fireEvent.click(screen.getByText("See what's there"));
  expect(await screen.findByText('Sign in to Google Drive')).toBeTruthy();
});

it('sends what is saved to the repository, and asks when it changed there too', async () => {
  const from = (mark: string, sends: boolean) => { const s: any = state({ company_name: 'Kiln' }); Object.assign(s.brandings[0], { source: { url: 'https://github.com/acme/brand.git' }, sends, mark }); return s; };
  api.get.mockResolvedValue(from('a', false));
  api.newer.mockResolvedValue({ newer: false, changed_here: true });
  api.send.mockResolvedValue(from('a', true));
  api.share.mockImplementation(async () => { api.newer.mockResolvedValue({ newer: true, changed_here: true }); return from('a', true); });
  show();
  expect(await screen.findByText('Save to the repository')).toBeTruthy();
  expect(api.share).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Another repository'), { target: { value: 'https://github.com/other/one' } });
  fireEvent.click(screen.getByLabelText(/Send my changes there/));
  await waitFor(() => expect(api.share).toHaveBeenCalledWith('p', 'branding', 'https://github.com/acme/brand', false));
  expect(await screen.findByText('Use theirs')).toBeTruthy();
  expect(screen.getByText('Use mine')).toBeTruthy();
  expect(api.share).toHaveBeenCalledTimes(1);
});
