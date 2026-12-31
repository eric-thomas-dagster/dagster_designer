// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { emailOf, isColor, pickable, withoutLinks } from '@/lib/emailPreview';

const preview = vi.fn(), test = vi.fn();
vi.mock('@/services/api', () => ({ emailsApi: { preview: (...a: any[]) => preview(...a), test: (...a: any[]) => test(...a) } }));
import { EmailPreview } from './EmailPreview';
import { ColorField } from './ColorField';

const SETTINGS = { resource_key: 'mail', sender: 'me@example.com', text_format: 'markdown' };
const show = (settings: Record<string, any> = SETTINGS, rows?: any[]) => {
  const client = new QueryClient();
  const page = (s: Record<string, any>) => <QueryClientProvider client={client}><EmailPreview projectId="p" settings={s} rows={rows} title="News" /></QueryClientProvider>;
  const r = render(page(settings));
  return { again: (s: Record<string, any>) => r.rerender(page(s)) };
};
beforeEach(() => { localStorage.clear(); preview.mockReset().mockResolvedValue({ subject: 'News', html: '<head></head><p>Hi</p>', text: 'Hi' }); test.mockReset(); });
afterEach(cleanup);

it('shows the email where it can do nothing', async () => {
  show();
  const frame = await screen.findByTitle('The email');
  expect(frame.getAttribute('sandbox')).toBe('');
  expect(frame.getAttribute('srcdoc')).toContain('<p>Hi</p>');
  expect(screen.getByText(/made up/)).toBeTruthy();
});

it('keeps the last email on screen while something is wrong', async () => {
  const { again } = show();
  await screen.findByTitle('The email');
  preview.mockResolvedValue({ error: 'The color has to look like #4136d1.' });
  again({ ...SETTINGS, accent_color: '#4' });
  expect((await screen.findByRole('alert')).textContent).toContain('color');
  expect(screen.getByTitle('The email')).toBeTruthy();
  expect((screen.getByText('Send me a test').closest('button') as HTMLButtonElement).disabled).toBe(true);
});

it('sends a test and remembers the address, and says why when it could not', async () => {
  test.mockResolvedValueOnce({ ok: false, message: 'No password yet.' }).mockResolvedValueOnce({ ok: true, message: 'Sent to me@example.com.' });
  show();
  await screen.findByTitle('The email');
  fireEvent.change(screen.getByLabelText('Send a test to'), { target: { value: 'me@example.com' } });
  fireEvent.click(screen.getByText('Send me a test'));
  await screen.findByText('No password yet.');
  expect(localStorage.length).toBe(0);
  fireEvent.click(screen.getByText('Send me a test'));
  await screen.findByText('Sent to me@example.com.');
  expect(test.mock.calls[1]).toEqual(['p', { settings: SETTINGS, title: 'News', to: 'me@example.com' }]);
  cleanup(); show();
  expect((screen.getByLabelText('Send a test to') as HTMLInputElement).value).toBe('me@example.com');
});

it('asks for a connection before a test', async () => {
  show({ ...SETTINGS, resource_key: '' });
  expect(await screen.findByText('Choose an email connection first.')).toBeTruthy();
  await waitFor(() => expect(preview).toHaveBeenCalled());
});

it('warns about a logo email programs do not show', async () => {
  show({ ...SETTINGS, logo_url: 'https://example.com/logo.svg' });
  expect((await screen.findByRole('alert')).textContent).toContain('SVG');
});

it('picks a color, or takes one that is typed', () => {
  const change = vi.fn();
  render(<ColorField label="Color" value="#d43" onChange={change} />);
  expect((screen.getByLabelText('Pick: Color') as HTMLInputElement).value).toBe('#dd4433');
  fireEvent.change(screen.getByLabelText('Pick: Color'), { target: { value: '#0b6e55' } });
  fireEvent.change(screen.getByLabelText('Color'), { target: { value: 'teal' } });
  expect(change.mock.calls).toEqual([['#0b6e55'], ['teal']]);
});

it('knows a color setting, a designed email and where links go', () => {
  expect([isColor('accent_color'), isColor('theme_color'), isColor('color'), isColor('car_color')]).toEqual([true, true, false, false]);
  expect(pickable('teal')).toBe('#4136d1');
  const step = (attributes: any) => [{ component_id: 'smtp_send_asset', instance_name: 'x', attributes }] as any;
  expect(emailOf(step({ text_format: 'markdown' }))).toBeTruthy();
  expect(emailOf(step({}))).toBeNull();
  expect(withoutLinks('<p>a</p>')).toBe('<base target="_blank"><p>a</p>');
});
