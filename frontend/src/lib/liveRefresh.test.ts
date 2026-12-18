import { describe, expect, it } from 'vitest';
import { affectsDefinitions, describeSync, mergeChanges, openFileImpact, reconnectDelayMs } from './liveRefresh';

describe('mergeChanges', () => {
  it('keeps the latest change per path, sorted', () => {
    expect(
      mergeChanges(
        [{ kind: 'added', path: 'b.py' }, { kind: 'modified', path: 'a.yaml' }],
        [{ kind: 'deleted', path: 'a.yaml' }, { kind: 'modified', path: 'c.sql' }],
      ),
    ).toEqual([
      { kind: 'deleted', path: 'a.yaml' },
      { kind: 'added', path: 'b.py' },
      { kind: 'modified', path: 'c.sql' },
    ]);
  });
});

describe('affectsDefinitions', () => {
  it('is true for code, YAML, SQL and config, false for notes', () => {
    expect(affectsDefinitions([{ kind: 'modified', path: 'src/p/defs/x/defs.yaml' }])).toBe(true);
    expect(affectsDefinitions([{ kind: 'modified', path: 'dbt_project/models/orders.sql' }])).toBe(true);
    expect(affectsDefinitions([{ kind: 'modified', path: 'pyproject.toml' }])).toBe(true);
    expect(affectsDefinitions([{ kind: 'modified', path: 'README.md' }, { kind: 'added', path: 'docs/a.png' }])).toBe(false);
  });
});

describe('openFileImpact', () => {
  it('reloads clean files, flags dirty ones, and reports deletions', () => {
    const open = [
      { path: 'src/p/a.py', isDirty: false },
      { path: '/src/p/b.py', isDirty: true },
      { path: 'src/p/c.py', isDirty: false },
      { path: 'src/p/untouched.py', isDirty: true },
    ];
    expect(
      openFileImpact(open, [
        { kind: 'modified', path: 'src/p/a.py' },
        { kind: 'modified', path: 'src/p/b.py' },
        { kind: 'deleted', path: 'src/p/c.py' },
      ]),
    ).toEqual({ reload: ['src/p/a.py'], conflicts: ['/src/p/b.py'], deleted: ['src/p/c.py'] });
  });
});

describe('describeSync', () => {
  it('summarizes, or says nothing when nothing changed', () => {
    expect(describeSync({ added: ['a'], updated: ['b', 'c'], removed: [] })).toBe(
      'Picked up changes made outside Designer: 1 component added, 2 components updated.',
    );
    expect(describeSync({ added: [], updated: [], removed: [] })).toBeNull();
  });
});

describe('reconnectDelayMs', () => {
  it('backs off to a minute', () => {
    expect(reconnectDelayMs(0)).toBe(5_000);
    expect(reconnectDelayMs(1)).toBe(10_000);
    expect(reconnectDelayMs(10)).toBe(60_000);
  });
});
