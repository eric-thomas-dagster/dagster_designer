import { describe, expect, it } from 'vitest';
import { arrangeFields, fieldWords, inputsFromMap, joinWords, sourceTakesOnlySql, stepTitle } from './stepForm';

const f = (extra: object = {}) => ({ type: 'string', ...extra });
const sort = {
  ascending: f({ type: 'boolean', default: true }), ascending_per_column: f(), asset_name: f(), backfill_policy: f(), by: f({ type: 'array' }),
  group_name: f(), limit: f(), na_position: f({ default: 'last' }), partition_type: f(), reset_index: f(), source: f(), upstream_asset_key: f(),
};

describe('arranging a step form', () => {
  it('asks for the name, the input and what is required first', () => {
    const p = arrangeFields(sort, ['asset_name', 'by']);
    expect(p.main).toEqual(['asset_name', 'source', 'upstream_asset_key', 'by']);
    expect(p.more).toEqual(['ascending', 'ascending_per_column', 'limit', 'na_position', 'reset_index']);
    expect(p.groups).toEqual({ partition: ['backfill_policy', 'partition_type'], metadata: ['group_name'] });
  });
  it('shows what an existing step has set, but not defaults', () => {
    const p = arrangeFields(sort, ['asset_name', 'by'], { limit: 10, na_position: 'last' });
    expect(p.main).toContain('limit');
    expect(p.more).toContain('na_position');
  });
  it('fills a form that requires little, without plumbing', () => {
    const p = arrangeFields({ timeout_seconds: f(), text: f(), max_rows: f(), style: f(), a: f(), b: f(), c: f() }, []);
    expect(p.main).toEqual(['text', 'style', 'a', 'b']);
    expect(p.more).toEqual(['timeout_seconds', 'max_rows', 'c']);
  });
  it('keeps a field next to the choice it depends on', () => {
    const when = (field: string) => ({ 'x-dagster-visible-when': { field, values: ['s3'] } });
    const p = arrangeFields({ asset_name: f(), target: f(), z: f(), bucket: f(when('target')), region: f(when('target')), deep: f(when('region')) }, ['asset_name', 'target']);
    expect(p.main).toEqual(['asset_name', 'target', 'bucket', 'region', 'deep', 'z']);
  });
  it('folds sign-in fields away when a saved connection can take their place', () => {
    const fields = { asset_name: f(), resource_key: f(), query: f(), user_env_var: f(), password_env_var: f(), account: f() };
    const isConnection = (n: string) => n === 'resource_key';
    const p = arrangeFields(fields, ['asset_name'], {}, isConnection, isConnection);
    expect(p.main).toEqual(['asset_name', 'resource_key', 'query']);
    expect(p.signIn).toEqual(['user_env_var', 'password_env_var', 'account']);
    expect(arrangeFields(fields, ['asset_name']).signIn).toEqual([]);
  });
  it('shows what a join is about', () => {
    const p = arrangeFields({ asset_name: f(), left_asset_key: f(), right_asset_key: f(), additional_asset_keys: f(), suffixes: f(), how: f(), on: f() }, ['asset_name', 'left_asset_key', 'right_asset_key']);
    expect(p.main).toEqual(['asset_name', 'left_asset_key', 'right_asset_key', 'how', 'on']);
  });
  it('never loses a field, and a required one is never tucked away', () => {
    const p = arrangeFields({ ...sort, retry_policy_max_retries: f() }, ['asset_name', 'by', 'group_name']);
    expect([...p.main, ...p.more, ...Object.values(p.groups).flat()].sort()).toEqual([...Object.keys(sort), 'retry_policy_max_retries'].sort());
    expect(p.main).toContain('group_name');
  });
});

it('says it in plain words', () => {
  expect(fieldWords('by', { description: 'Columns to sort by' }, false)).toEqual({ label: 'Columns to sort by' });
  expect(fieldWords('how', { description: "Join type: 'left'" }, true).label).toBe('Which rows to keep');
  expect(fieldWords('how', { description: "Fill method: 'mean'" }, true).label).toBe('How');
  expect(fieldWords('asset_name', { description: 'Output Dagster asset name' }, true).label).toBe('Name');
  expect(fieldWords('asset_name', { description: 'Output Dagster asset name' }, false)).toEqual({ label: 'Asset Name', help: 'Output Dagster asset name' });
  expect(joinWords('how', "Join type: 'left'", 'left')).toBe('Everything in the first table (left)');
  expect(joinWords('how', 'Fill method', 'left')).toBeUndefined();
  expect(stepTitle('SortComponent', 'x.SortComponent')).toBe('Sort');
  expect(stepTitle('CSV File', 'x.Y')).toBe('CSV File');
});

it('knows which steps take SQL as a warehouse query', () => {
  expect(sourceTakesOnlySql({ description: '{kind: warehouse_query, resource_key: x, sql: <query>}' })).toBe(true);
  expect(sourceTakesOnlySql({ description: 'Shapes: {kind: sql, query}, {kind: csv, path}' })).toBe(false);
  expect(sourceTakesOnlySql({ description: 'Inline source config (sql/csv/inline).' })).toBe(false);
});

it('takes inputs from the map only for a step that has a setting for them', () => {
  const graph = { nodes: [{ id: 'a', data: { asset_key: 'orders' } }, { id: 's', data: { label: 'orders_sorted' } }], edges: [{ source: 'a', target: 's' }] };
  const step = (attributes: object) => ({ id: 'comp-1', label: 'orders_sorted', attributes });
  expect(inputsFromMap(step({}), graph, { upstream_asset_keys: f() })).toEqual(['orders']);
  // Sort only knows `upstream_asset_key`: writing the plural one made Dagster refuse the whole project.
  expect(inputsFromMap(step({}), graph, sort)).toEqual([]);
  expect(inputsFromMap(step({ upstream_asset_keys: ['x'] }), graph, { upstream_asset_keys: f() })).toEqual([]);
  expect(inputsFromMap(step({ source: { kind: 'csv' } }), graph, { upstream_asset_keys: f(), source: f() })).toEqual([]);
});
