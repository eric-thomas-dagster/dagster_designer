import { beforeEach, expect, it, vi } from 'vitest';

/** A project whose steps are all fine unless one says `bad`. Checks are answered when the test says so. */
const h = vi.hoisted(() => ({ steps: [] as any[], checks: [] as (() => void)[], project: () => ({ id: 'p', components: [] as any[], graph: { nodes: [], edges: [] } }) }));
vi.mock('@/components/Notifications', () => ({ notify: { problem: vi.fn() } }));
vi.mock('@/hooks/useProject', () => ({
  useProjectStore: { getState: () => ({ currentProject: { ...h.project(), components: h.steps }, setCurrentProject: (p: any) => { h.steps = p.components; } }), subscribe: vi.fn() },
}));
vi.mock('@/services/api', () => ({
  projectsApi: {
    update: async (_: string, u: any) => ({ ...h.project(), components: u.components }),
    validate: () => new Promise((done) => h.checks.push(() => {
      const bad = h.steps.filter((s) => s.attributes.bad).map((s) => s.id);
      done({ valid: !bad.length, error: 'bad', failing_components: bad });
    })),
  },
}));
const { saveEdit } = await import('./stepEdits');

const step = (id: string, attributes: any) => ({ id, attributes, component_type: 'x', label: id }) as any;
const settings = (id: string) => h.steps.find((s) => s.id === id)?.attributes;
const answer = async (n: number) => { await vi.waitFor(() => expect(h.checks.length).toBeGreaterThan(n)); h.checks[n](); };
beforeEach(() => { h.steps = [step('a', { v: 1 }), step('b', { v: 1 })]; h.checks = []; });

it('puts back only the step that broke the project, not what was saved meanwhile', async () => {
  const bad = saveEdit('p', step('a', { bad: true }));
  const good = saveEdit('p', step('b', { v: 2 }));
  await good.written;
  await answer(0); await answer(1);
  expect((await bad.result).ok).toBe(false);
  expect((await good.result).ok).toBe(true);
  expect(settings('a')).toEqual({ v: 1 });
  expect(settings('b')).toEqual({ v: 2 });
});
it('goes back to what last worked when the same step is saved twice', async () => {
  const first = saveEdit('p', step('a', { bad: 1 }));
  const second = saveEdit('p', step('a', { bad: 2 }));
  await second.written;
  await answer(0); await answer(1); await answer(2);
  expect(await first.result).toEqual({ ok: true, replaced: true });
  expect((await second.result).ok).toBe(false);
  expect(settings('a')).toEqual({ v: 1 });
});
it('keeps a good save that was not checked yet when the next one is bad', async () => {
  saveEdit('p', step('a', { v: 2 }));
  const second = saveEdit('p', step('a', { bad: 1 }));
  await second.written;
  await answer(0); await answer(1); await answer(2);
  expect((await second.result).ok).toBe(false);
  expect(settings('a')).toEqual({ v: 2 });
});
it('keeps the second save when it mends the first', async () => {
  saveEdit('p', step('a', { bad: 1 }));
  const second = saveEdit('p', step('a', { v: 3 }));
  await second.written;
  await answer(0); await answer(1);
  expect((await second.result).ok).toBe(true);
  expect(settings('a')).toEqual({ v: 3 });
});
it('does not bring back a step that was deleted meanwhile', async () => {
  const bad = saveEdit('p', step('a', { bad: 1 }));
  await bad.written;
  const check = answer(0);
  await check;
  h.steps = h.steps.filter((s) => s.id !== 'a');
  await bad.result;
  expect(settings('a')).toBeUndefined();
});
