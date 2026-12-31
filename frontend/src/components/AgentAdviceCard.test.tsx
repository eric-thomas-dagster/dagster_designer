// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { agentsApi } from '@/services/api';
import { AgentAdviceCard } from './AgentAdviceCard';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const show = () => render(<QueryClientProvider client={new QueryClient()}><AgentAdviceCard projectId="p" of={{ component: 'c' }} assets={['a']} label={() => 'Use'} onUse={() => {}} /></QueryClientProvider>);
const button = () => screen.getByRole('button', { name: 'Suggest improvements' }) as HTMLButtonElement;

it('says why it can’t suggest anything yet, and can once somebody says what goes wrong', async () => {
  vi.spyOn(agentsApi, 'advice').mockResolvedValue({ found: [], runs: 0, suggestions: null, ready: true } as any);
  show();
  await screen.findByText(/nothing to learn from\. Run it first/);
  expect(button().disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('What does it get wrong?'), { target: { value: 'Too long' } });
  expect(button().disabled).toBe(false);
});

it('says when its runs could not be read, and tries again', async () => {
  const advice = vi.spyOn(agentsApi, 'advice').mockRejectedValueOnce({ response: { data: { detail: 'Dagster+ is away.' } } }).mockResolvedValue({ found: [], runs: 2, suggestions: null, ready: true } as any);
  show();
  expect((await screen.findByRole('alert')).textContent).toContain('Dagster+ is away.');
  fireEvent.click(screen.getByText('Try again'));
  await screen.findByText(/last 2 runs/);
  expect(button().disabled).toBe(false);
  expect(advice).toHaveBeenCalledTimes(2);
});
