// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { AgentDetailPage } from './AgentDetailPage';

afterEach(cleanup);
const page = (testing: boolean) => (
  <QueryClientProvider client={new QueryClient()}>
    <AgentDetailPage name="Inbox" steps={[]} reading={false} days={30} onDays={() => {}} actions={null} onBack={() => {}} receipts={{ projectId: 'p', assets: ['inbox_answer'] }}
      rules={<input aria-label="A limit" />} tests={<p>Its tests</p>} testing={testing} dialogs={<p>A window</p>}><p>Its picture</p></AgentDetailPage>
  </QueryClientProvider>
);
const seen = (text: string) => !screen.getByText(text).closest('[hidden]');

it('shows one part at a time, and keeps what was typed in another', () => {
  render(page(false));
  expect([seen('Its picture'), seen('Its tests'), seen('A window')]).toEqual([true, false, true]);
  fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
  fireEvent.change(screen.getByLabelText('A limit'), { target: { value: '5' } });
  fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
  expect(screen.getByLabelText<HTMLInputElement>('A limit').value).toBe('5');
  expect(screen.getByRole('tab', { name: 'Overview' }).getAttribute('aria-selected')).toBe('true');
});

it('goes to the tests when one is made from a receipt', () => {
  const { rerender } = render(page(false));
  rerender(page(true));
  expect([seen('Its picture'), seen('Its tests')]).toEqual([false, true]);
});
