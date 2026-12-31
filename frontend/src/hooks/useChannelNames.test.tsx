// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { connectionsApi } from '@/services/api';
import { useProjectStore } from './useProject';
import { useChannelNames } from './useChannelNames';

afterEach(() => vi.restoreAllMocks());

it('shows channels by name, and leaves what it does not know', async () => {
  useProjectStore.setState({ currentProject: { id: 'p', components: [] } as any });
  const values = vi.spyOn(connectionsApi, 'values').mockImplementation(async (_p, { search }: any) => ({ values: search === 'C0123ABCDEF' ? [{ id: 'C0123ABCDEF', name: '#orders' }] : [], found: 1 }) as any);
  const agent = { source: { kind: 'slack', connection: 'slack', channels: ['C0123ABCDEF', '#news', 'C0999ZZZZZZ'] }, slack_reply: { connection: 'slack', channel: 'C0123ABCDEF' } };
  const client = new QueryClient();
  const { result } = renderHook(() => useChannelNames(agent), { wrapper: ({ children }: any) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
  await waitFor(() => expect(result.current.slack_reply.channel).toBe('#orders'));
  expect(result.current.source.channels).toEqual(['#orders', '#news', 'C0999ZZZZZZ']);
  expect(agent.slack_reply.channel).toBe('C0123ABCDEF');
  expect(values).toHaveBeenCalledTimes(2);
});
