// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { changeStep } from './changeStep';

const h = vi.hoisted(() => ({ patch: vi.fn(), problem: vi.fn() }));
vi.mock('@/services/api', async (real) => ({ ...(await real<object>()), default: { patch: h.patch } }));
vi.mock('@/components/Notifications', () => ({ notify: { problem: h.problem } }));

const settings = () => useProjectStore.getState().currentProject!.components[0].attributes;

describe('changing the settings of a step', () => {
  beforeEach(() => {
    h.patch.mockReset(); h.problem.mockReset();
    useProjectStore.setState({ currentProject: { id: 'p', components: [{ id: 'a', attributes: { policy: 1, name: 'x' } }] } as any, loadProject: vi.fn(async () => {}) });
  });

  it('shows at once, before it is saved', async () => {
    let done = (_: unknown) => {};
    h.patch.mockReturnValue(new Promise((r) => { done = r; }));
    const { saved } = changeStep('p', 'a', { retries: 2 }, ['policy']);
    expect(settings()).toEqual({ name: 'x', retries: 2 });
    done({});
    expect(await saved).toBe(true);
  });

  it('goes back when the project would no longer load', async () => {
    h.patch.mockRejectedValue(new Error('no'));
    expect(await changeStep('p', 'a', { policy: 9 }).saved).toBe(false);
    expect(settings()).toEqual({ policy: 1, name: 'x' });
    expect(h.problem).toHaveBeenCalledTimes(1);
  });

  it('saves one after the other', async () => {
    const order: string[] = [];
    h.patch.mockImplementation(async (_: string, b: any) => { order.push(`start ${b.attributes.n}`); await Promise.resolve(); order.push(`end ${b.attributes.n}`); });
    await Promise.all([changeStep('p', 'a', { n: 1 }).saved, changeStep('p', 'a', { n: 2 }).saved]);
    expect(order).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
    expect(settings()).toMatchObject({ n: 2 });
  });
});
