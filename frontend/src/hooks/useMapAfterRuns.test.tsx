// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useMapAfterRuns } from './useMapAfterRuns';
import { useProjectStore } from './useProject';
import { ASSETS_RAN_EVENT, RUN_ENDED_EVENT } from '@/lib/runResult';

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('the map after a run', () => {
  it('asks once how the boxes are, also when the same run is reported twice', () => {
    vi.useFakeTimers();
    const refreshLiveStatus = vi.fn(async () => {});
    useProjectStore.setState({ currentProject: { id: 'p1' } as any, refreshLiveStatus });
    const client = new QueryClient();
    const again = vi.spyOn(client, 'invalidateQueries');
    const { unmount } = renderHook(() => useMapAfterRuns(), { wrapper: ({ children }: any) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    window.dispatchEvent(new CustomEvent(RUN_ENDED_EVENT));
    window.dispatchEvent(new CustomEvent(ASSETS_RAN_EVENT, { detail: { assetKeys: ['a'] } }));
    vi.advanceTimersByTime(400);
    expect(refreshLiveStatus.mock.calls).toEqual([['p1']]);
    expect(again).toHaveBeenCalledWith({ queryKey: ['last-made', 'p1'] });
    unmount();
    window.dispatchEvent(new CustomEvent(RUN_ENDED_EVENT));
    vi.advanceTimersByTime(400);
    expect(refreshLiveStatus).toHaveBeenCalledTimes(1);
  });
});
