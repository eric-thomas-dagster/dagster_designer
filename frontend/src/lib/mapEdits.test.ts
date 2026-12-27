// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { createHistory, createLineQueue, droppedStep, makesLoop, readsFrom, underPoint, type LineChange } from './mapEdits';

describe('undo', () => {
  it('goes back and forth, and a new edit forgets what was undone', () => {
    const at: string[] = [];
    const h = createHistory();
    const edit = (n: string) => ({ undo: () => at.push(`-${n}`), redo: () => at.push(`+${n}`) });
    h.push(edit('a')); h.push(edit('b'));
    h.undo(); h.undo(); h.redo();
    expect(at).toEqual(['-b', '-a', '+a']);
    h.push(edit('c'));
    expect(h.canRedo).toBe(false);
    expect(h.redo()).toBe(false);
  });
  it('drops an edit that did not work out', () => {
    const h = createHistory(); const e = { undo: vi.fn(), redo: vi.fn() };
    h.push(e); h.forget(e);
    expect(h.undo()).toBe(false);
  });
});

describe('drawing lines', () => {
  const setup = (over: Partial<{ save: (c: LineChange) => Promise<unknown>; read: () => Promise<string> }> = {}) => {
    const log: string[] = [];
    const say = (c: LineChange) => `${c.add ? '+' : '-'}${c.source}>${c.target}`;
    const onDone = vi.fn(); const onFail = vi.fn();
    const q = createLineQueue<string>({
      save: over.save ?? (async (c) => { log.push(say(c)); }),
      read: over.read ?? (async () => { log.push('read'); return 'project'; }),
      onDone, onFail,
    });
    return { q, log, onDone, onFail };
  };
  const line = (source: string, target: string, add = true): LineChange => ({ add, source, target });

  it('saves lines in order and reads the project once', async () => {
    const { q, log, onDone } = setup();
    q.add(line('a', 'b')); q.add(line('b', 'c')); q.add(line('a', 'b', false));
    await q.idle();
    expect(log).toEqual(['+a>b', '+b>c', '-a>b', 'read']);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(q.busy).toBe(false);
  });
  it('a line drawn during the read waits, and the older picture is not shown', async () => {
    let first = true; const holder: { q?: ReturnType<typeof setup>['q'] } = {};
    const { q, onDone } = setup({ read: async () => { if (first) { first = false; holder.q!.add(line('b', 'c')); return 'old'; } return 'new'; } });
    holder.q = q;
    await q.add(line('a', 'b'));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone.mock.calls[0][0]).toBe('new');
    expect(onDone.mock.calls[0][1]).toHaveLength(2);
  });
  it('takes lines back when the project no longer loads', async () => {
    const saved: string[] = []; let reads = 0;
    const { q, onDone, onFail } = setup({
      save: async (c) => { saved.push(`${c.add ? '+' : '-'}${c.source}>${c.target}`); },
      read: async () => { if (!reads++) throw new Error('a cycle'); return 'as it was'; },
    });
    await q.add(line('b', 'a'));
    expect(saved).toEqual(['+b>a', '-b>a']);
    expect(onDone).not.toHaveBeenCalled();
    expect(onFail.mock.calls[0][2]).toBe('as it was');
    await q.add(line('a', 'c'));
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});

it('knows a line that would make a loop', () => {
  const lines = [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }, { source: 'a', target: 'c' }];
  expect(makesLoop(lines, 'c', 'a')).toBe(true);
  expect(makesLoop(lines, 'a', 'a')).toBe(true);
  expect(makesLoop(lines, 'c', 'd')).toBe(false);
  expect(makesLoop([...lines, { source: 'c', target: 'b' }], 'x', 'a')).toBe(false);
});

describe('where something was dropped', () => {
  const html = `<div class="react-flow__node react-flow__node-asset" data-id="orders"><p id="in"></p></div>
    <svg><g class="react-flow__edge" data-testid="rf__edge-a_to_b"><path id="line"></path></g></svg><div id="open"></div>`;
  const at = (map: (x: number, y: number) => string[]) => {
    document.body.innerHTML = html;
    return { elementsFromPoint: (x: number, y: number) => map(x, y).map((s) => document.querySelector(s)!) };
  };
  it('is a box before a line, a line within a few pixels, else nothing', () => {
    expect(underPoint(0, 0, at(() => ['#line', '#in']))).toEqual({ node: 'orders' });
    expect(underPoint(0, 0, at((_x, y) => (y === 12 ? ['#line'] : ['#open'])))).toEqual({ edge: 'a_to_b' });
    expect(underPoint(0, 0, at(() => ['#open']))).toEqual({});
  });
  it('recognises the new step by its kind, or by what it reads', () => {
    const steps = [{ id: 'o', key: 'orders', type: 'x.CsvFile' }, { id: 'n', key: 'fresh', type: 'lib.Clean' }];
    expect(droppedStep({ known: ['orders'], type: 'other.Clean' }, steps, [])).toBe('fresh');
    expect(droppedStep({ known: ['orders'], after: 'orders', type: 'x.Transform' }, steps, [{ source: 'o', target: 'n' }])).toBe('fresh');
    expect(droppedStep({ known: ['orders'], type: 'x.Transform' }, steps, [])).toBeUndefined();
    expect(droppedStep({ known: ['orders', 'fresh'], type: 'x.Clean' }, steps, [])).toBeUndefined();
  });
  it('fills in what the step reads in the shape its form takes', () => {
    expect(readsFrom({ upstream_asset_key: { type: 'string' } }, 'a')).toEqual({ upstream_asset_key: 'a' });
    expect(readsFrom({ upstream_asset_keys: { type: 'string' } }, 'a')).toEqual({ upstream_asset_keys: 'a' });
    expect(readsFrom({ upstream_asset_keys: { anyOf: [{ type: 'array' }, { type: 'null' }] } }, 'a')).toEqual({ upstream_asset_keys: ['a'] });
    expect(readsFrom({ left_asset_key: {}, right_asset_key: {} }, 'a')).toEqual({ left_asset_key: 'a' });
    expect(readsFrom({ file_path: {} }, 'a')).toBeUndefined();
  });
});
