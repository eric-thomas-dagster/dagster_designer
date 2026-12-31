// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ getStatus: vi.fn(), start: vi.fn() }));
vi.mock('@/services/api', () => ({ dagsterUIApi: api }));
vi.mock('@/hooks/useProject', () => ({ useProjectStore: { getState: () => ({ currentProject: null }), setState: vi.fn() } }));
import { needDagster, startDagster } from './dagsterUp';

beforeEach(() => { api.getStatus.mockReset().mockResolvedValue({ running: false }); api.start.mockReset().mockResolvedValue({}); });

describe('needDagster', () => {
  it('waits for the start that comes with opening the project', async () => {
    expect(await needDagster('new')).toBe(false);
    expect(api.start).not.toHaveBeenCalled();
  });
  it('starts it again when it stopped, once for everybody who asks', async () => {
    await startDagster('a');
    api.start.mockClear();
    expect(await Promise.all([needDagster('a'), needDagster('a')])).toEqual([true, true]);
    expect(api.start).toHaveBeenCalledTimes(1);
  });
  it('leaves a running one alone', async () => {
    api.getStatus.mockResolvedValue({ running: true });
    await startDagster('b');
    expect(await needDagster('b')).toBe(true);
    expect(api.start).not.toHaveBeenCalled();
  });
  it('does not try over and over when it cannot start', async () => {
    api.start.mockRejectedValue(new Error('broken'));
    expect(await startDagster('c')).toBe(false);
    expect(await needDagster('c')).toBe(false);
    expect(api.start).toHaveBeenCalledTimes(1);
  });
});
