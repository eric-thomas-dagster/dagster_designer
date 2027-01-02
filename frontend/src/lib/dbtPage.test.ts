import { describe, expect, it } from 'vitest';
import { counts, lateAfter, MODEL_FILTERS, runWord, selectorWords, testAbout, testGroup, testWord, howIsIt } from './dbtPage';

const m = (name: string, more = {}) => ({ unique_id: `model.s.${name}`, name, resource_type: 'model', ...more });

describe('the dbt page in words', () => {
  it('counts models apart from seed files, and a skipped one as neither', () => {
    const c = counts([m('a', { description: 'x', tests: ['t'], last_run_status: 'success' }), m('b', { last_run_status: 'error' }), m('c', { last_run_status: 'skipped' }), m('part', { materialization: 'ephemeral' }), m('d'),
      { unique_id: 'seed.s.r', name: 'r', resource_type: 'seed', last_run_status: 'success' }]);
    expect(c).toMatchObject({ models: 5, besides: '1 seed file', described: 1, tested: 1, worked: 2, failed: 1, skipped: 1, lastRun: 'of 5, 1 failed, 1 skipped and 1 not run yet' });
    expect(counts([m('a')]).lastRun).toBe('nothing has run yet');
  });
  it('keeps a warning, a failure and a test that could not run apart', () => {
    expect(['pass', 'fail', 'warn', 'error', 'skipped', null, 'planned'].map(testGroup)).toEqual(['pass', 'fail', 'warn', 'broken', 'skipped', 'never', 'never']);
    expect(testAbout('not_null', 'id')).toBe('id is never empty');
    expect(testAbout('singular', null, 'assert_total_is_positive')).toBe('assert total is positive');
    expect(testWord('fail')).toBe("Didn't pass");
    expect(testWord('error')).toBe("Couldn't run");
    expect(runWord('runtime error')).toBe('Failed');
  });
  it('finds what needs a look', () => {
    const has = (id: string, x: any) => MODEL_FILTERS.find((f) => f.id === id)!.has(x);
    expect(has('failed', m('a', { last_run_status: 'success', tests_detail: [{ last_run_status: 'fail' }] }))).toBe(true);
    expect(has('failed', m('a', { last_run_status: 'success', tests_detail: [{ last_run_status: 'warn' }] }))).toBe(false);
    expect(has('no-description', m('a', { description: 'dbt model for: a\n\nselect 1' }))).toBe(true);
    expect(has('no-tests', { ...m('r'), resource_type: 'seed' })).toBe(false);
  });
  it('says when a source is late', () => {
    expect(lateAfter({ count: 1, period: 'day' }, { count: 36, period: 'hour' })).toBe('Warns after 1 day, fails after 36 hours');
    expect(lateAfter({ count: null, period: null }, null)).toBe('Not checked');
  });
});

describe('a saved selector in a sentence', () => {
  it.each([
    [{ method: 'path', value: 'models/staging' }, 'Picks everything in models/staging.'],
    [{ method: 'tag', value: 'nightly' }, 'Picks everything tagged “nightly”.'],
    [{ method: 'fqn', value: 'shop.staging.stg_orders' }, 'Picks stg_orders.'],
    [{ method: 'fqn', value: 'customers', childrens_parents: true }, 'Picks customers with everything after it and all that needs.'],
    [{ union: [{ method: 'fqn', value: '*' }, { exclude: [{ method: 'path', value: 'models/staging' }] }] }, 'Picks everything, except everything in models/staging.'],
    [{ union: [{ method: 'fqn', value: 'customers' }, { method: 'fqn', value: 'orders', parents: true }] }, 'Picks customers and orders with everything before it.'],
    [{ intersection: [{ tag: 'nightly' }, { method: 'config.materialized', value: 'table' }] }, 'Picks what is both everything tagged “nightly” and everything built as tables.'],
    ['tag:nightly+ +orders', 'Picks everything tagged “nightly” with everything after it and orders with everything before it.'],
    ['@orders', 'Picks orders with everything after it and all that needs.'],
    [{}, 'Picks nothing yet.'],
    [null, 'Picks nothing yet.'],
  ])('%j', (definition, said) => { expect(selectorWords(definition)).toBe(said); });
});

it('says in one line how a whole dbt project is doing', () => {
  const m = (name: string, last_run_status: string | null, asset_key: string | null = name) => ({ unique_id: name, name, resource_type: 'model', asset_key, last_run_status });
  expect(howIsIt([])).toEqual({ text: 'No models yet', sign: 'none' });
  expect(howIsIt([m('a', null, null), m('b', null, null)])).toEqual({ text: '2 models, not on the map yet', sign: 'map' });
  expect(howIsIt([m('a', 'success'), m('b', 'error')])).toEqual({ text: '2 models, 1 failed', sign: 'bad' });
  expect(howIsIt([m('a', 'success'), m('b', null)])).toEqual({ text: '2 models, 1 not run yet', sign: 'none' });
  expect(howIsIt([m('a', 'success')])).toEqual({ text: '1 model, all worked', sign: 'good' });
});
