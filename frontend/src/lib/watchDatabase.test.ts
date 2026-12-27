import { describe, expect, it } from 'vitest';
import { bySchema, checkCount, columnsFor, kindsFor, withAdded, inBatches, isWatchedTable, resultsInWords, rowsInWords, tableId, withCheck } from './watchDatabase';
import { buildAlert, describeAlert } from './localAlert';

const table = (schema: string, name: string) => ({ schema, name, view: false, rows: 1 });

describe('watching a database', () => {
  it('groups tables by schema and searches both names', () => {
    const all = [table('sales', 'orders'), table('sales', 'refunds'), table('hr', 'people')];
    expect(bySchema(all, '').map(([s, t]) => [s, t.length])).toEqual([['sales', 2], ['hr', 1]]);
    expect(bySchema(all, 'SALES.o')).toEqual([['sales', [all[0]]]]);
    expect(bySchema(all, 'zzz')).toEqual([]);
  });
  it('says sizes in words', () => {
    expect([null, 1, 2340, 1_250_000, 3e9].map(rowsInWords)).toEqual(['', '1 row', '2,340 rows', '1.3 million rows', '3 billion rows']);
  });
  it('knows the tables that are only watched', () => {
    const at = (source: string, is_executable = false) => isWatchedTable({ source, is_executable });
    expect(at('src/shop/defs/watch_shop_db/defs.yaml:1')).toBe(true);
    expect(at('src\\shop\\defs\\watch_shop_db\\defs.yaml:1')).toBe(true);
    expect(at('src/shop/defs/orders/defs.yaml:1')).toBe(false);
    expect(at('src/shop/defs/watch_shop_db/defs.yaml:1', true)).toBe(false);
    expect(isWatchedTable(undefined)).toBe(false);
  });
  it('looks at a few tables at a time', () => {
    expect(inBatches([1, 2, 3, 4, 5, 6, 7]).map((b) => b.length)).toEqual([5, 2]);
    expect(inBatches([])).toEqual([]);
  });
  it('counts only checks that look at something', () => {
    const t = [{ schema: 's', name: 't', checks: [
      { id: 'a', kind: 'rows' as const, text: '', on: true, min_rows: 1 },
      { id: 'b', kind: 'blank' as const, text: '', on: true, columns: [{ name: 'x', on: false }] },
    ] }];
    expect(checkCount(t)).toBe(1);
    expect(checkCount(withCheck(t, tableId(t[0]), 'a', { on: false }))).toBe(0);
  });
  it('adds a check, and replaces the same one', () => {
    const t = [{ schema: 's', name: 't', checks: [{ id: 'a', kind: 'values' as const, text: 'old', on: true }] }];
    const id = tableId(t[0]);
    expect(withAdded(t, id, { id: 'b', kind: 'added', text: 'new', on: true })[0].checks.map((c) => c.text)).toEqual(['old', 'new']);
    expect(withAdded(t, id, { id: 'a', kind: 'values', text: 'new', on: true })[0].checks.map((c) => c.text)).toEqual(['new']);
  });
  it('offers only the checks a table has columns for', () => {
    const ids = (families: ('number' | 'text' | 'time')[]) => kindsFor(families.map((family, i) => ({ name: `c${i}`, family }))).map((k) => k.id);
    expect(ids(['text'])).toEqual(['values', 'filled', 'unique', 'looks', 'found', 'columns', 'sql']);
    expect(ids(['time', 'number'])).toEqual(['between', 'values', 'filled', 'unique', 'found', 'usual', 'columns', 'sql']);
    expect(ids(['time', 'time'])).toContain('order');
    expect(ids([])).toEqual(['sql']);
    expect(columnsFor('looks', [{ name: 'a', family: 'text' }, { name: 'b', family: 'number' }]).map((c) => c.name)).toEqual(['a']);
  });
  it('only counts results of this run', () => {
    const at = Date.parse('2026-12-27T10:00:00Z');
    const m = (label: string, last_status: string, last_run_at: string) => ({ target_asset_keys: ['db/s/t'], label, last_status, last_run_at });
    const checks = ['db/s/t:a', 'db/s/t:b'];
    expect(resultsInWords([m('a', 'pass', '2026-12-27T10:01:00Z'), m('b', 'pass', '2026-12-26T10:01:00Z')], checks, at).words).toBe('Checked 1 of 2…');
    const r = resultsInWords([m('a', 'pass', '2026-12-27T10:01:00Z'), m('b', 'fail', '2026-12-27T10:01:00Z')], checks, at);
    expect([r.words, r.failed]).toEqual(['1 of 2 checks found a problem.', ['t: b']]);
    const b = resultsInWords([m('a', 'error', '2026-12-27T10:01:00Z'), m('b', 'pass', '2026-12-27T10:01:00Z')], checks, at);
    expect([b.words, b.broken, b.failed]).toEqual(['1 of 2 checks couldn’t run.', ['t: a'], []]);
  });
  it('sends a message about checks instead of steps', () => {
    const { attributes } = buildAlert({ steps: [], checks: ['db/s/t:a'], channel: 'slack', webhook: 'https://x', to: '', from: '', server: '', password: '', alsoRecovery: false }, []);
    expect(attributes).toMatchObject({ checks: ['db/s/t:a'] });
    expect(attributes.assets).toBeUndefined();
    expect(describeAlert({ slack: {}, checks: ['a', 'b', 'c', 'd'] })).toBe('Slack message when any of 4 checks fails');
  });
});
