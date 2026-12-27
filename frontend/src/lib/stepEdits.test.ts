import { describe, expect, it, vi } from 'vitest';

vi.mock('@/components/Notifications', () => ({ notify: { problem: vi.fn() } }));
vi.mock('@/hooks/useProject', () => ({ useProjectStore: { getState: () => ({ currentProject: null }), subscribe: vi.fn() } }));
vi.mock('@/services/api', () => ({ projectsApi: {} }));

import { createAddWatcher } from './stepEdits';

const ids = (listed: string[], drawn = listed) => ({ listed, drawn });

function setup() {
  let time = 1_000;
  const added = vi.fn();
  const w = createAddWatcher(added, () => time);
  w.see('p', ids(['a']));
  return { w, added, later: (ms: number) => { time += ms; } };
}

describe('createAddWatcher', () => {
  it('counts what shows up after a save, once', () => {
    const { w, added } = setup();
    w.expect();
    w.see('p', ids(['a', 'b'], ['a']));
    w.see('p', ids(['a', 'b']));
    expect(added.mock.calls).toEqual([['p', ['b']]]);
  });

  it('takes several added together as one', () => {
    const { w, added } = setup();
    w.expect();
    w.see('p', ids(['a', 'b', 'c']));
    expect(added.mock.calls).toEqual([['p', ['b', 'c']]]);
  });

  it('leaves steps from elsewhere alone: a pull, another project, long after the save', () => {
    const { w, added, later } = setup();
    w.see('p', ids(['a', 'pulled']));
    w.expect();
    w.see('q', ids(['x', 'y']));
    w.see('q', ids(['x', 'y', 'z']));
    w.expect();
    later(10 * 60_000);
    w.see('q', ids(['x', 'y', 'z', 'late']));
    expect(added).not.toHaveBeenCalled();
  });

  it('does not take a step brought back by Redo for a new one, but does when it is added again later', () => {
    const { w, added } = setup();
    w.expect();
    w.ignore(['b']);
    w.see('p', ids(['a', 'b']));
    expect(added).not.toHaveBeenCalled();
    w.see('p', ids(['a']));
    w.expect();
    w.see('p', ids(['a', 'b']));
    expect(added).toHaveBeenCalledTimes(1);
  });

  it('goes by what is on the map for a project that keeps no list', () => {
    const { w, added } = setup();
    w.expect();
    w.see('p', ids(['a'], ['a', 'b']));
    expect(added.mock.calls).toEqual([['p', ['b']]]);
  });
});
