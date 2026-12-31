// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiAssistantPanel } from './AiAssistantPanel';

const h = vi.hoisted(() => ({ any: true }));
vi.mock('@/services/api', () => ({ aiApi: { providers: async () => ({ any_available: h.any }) } }));

const show = (fetchInsights: () => Promise<any>) => render(
  <QueryClientProvider client={new QueryClient()}><AiAssistantPanel subtitle="About it" suggestions={[]} fetchInsights={fetchInsights} ask={async () => ({ answer: '' })} /></QueryClientProvider>);

describe('the assistant on a page', () => {
  beforeEach(() => { h.any = true; });
  afterEach(cleanup);

  it('asks the AI only once it is opened, and only once', async () => {
    const ask = vi.fn(async () => ({ summary: 'All is well.', insights: [] }));
    show(ask);
    await Promise.resolve();
    expect(ask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('About it'));
    await screen.findByText('All is well.');
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(screen.getByText('About it'));
    fireEvent.click(screen.getByText('About it'));
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('says when there is no answer, and tries again', async () => {
    const ask = vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValue({ summary: 'Now it works.', insights: [] });
    show(ask);
    fireEvent.click(screen.getByText('About it'));
    fireEvent.click(await screen.findByText('Try again'));
    await screen.findByText('Now it works.');
  });

  it('isn’t there without an AI', async () => {
    h.any = false;
    show(async () => ({ summary: '', insights: [] }));
    await vi.waitFor(() => expect(screen.queryByText('About it')).toBeNull());
  });
});
