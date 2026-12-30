import { describe, expect, it } from 'vitest';
import { applyStep, castValue, newStep, parseDateValue, stepToOps, type RecipeStep } from './recipeSteps';
import { recipeToPipelineOps, recipeToWarehouseOps } from './recipeOps';

describe('recipe steps: preview', () => {
  it('casts leniently', () => {
    expect(castValue(' 3.6', 'integer')).toBe(4);
    expect(['2.5', '3.5', '1200.5', '-2.5'].map((v) => castValue(v, 'integer') + 0)).toEqual([2, 4, 1200, -2]);
    expect(castValue('x', 'decimal')).toBeNull();
    // The way people write amounts. A comma that isn't between thousands is not guessed at.
    expect(['1,200.50', '$55.25', '-€ 1,234,567', '1.200,50', '1,20', '1,2345'].map((v) => castValue(v, 'decimal')))
      .toEqual([1200.5, 55.25, -1234567, null, null, null]);
    expect(castValue('', 'decimal')).toBeNull();
    expect(castValue('Yes', 'boolean')).toBe(true);
    expect(castValue('0', 'boolean')).toBe(false);
    expect(castValue('maybe', 'boolean')).toBeNull();
    expect(castValue(5, 'text')).toBe('5');
    expect(castValue(null, 'text')).toBeNull();
  });

  it('parses dates in the chosen format', () => {
    expect(parseDateValue('03/14/2025', '%m/%d/%Y')).toBe('2025-03-14');
    expect(parseDateValue('14/03/2025', '%d/%m/%Y')).toBe('2025-03-14');
    expect(parseDateValue('13/14/2025', '%m/%d/%Y')).toBeNull();
    expect(parseDateValue('2025-02-30', '%Y-%m-%d')).toBeNull();
    expect(parseDateValue('2025-03-14T10:00', 'auto')).toBe('2025-03-14');
    expect(parseDateValue('2025-03-14 09:30:00', '%Y-%m-%d %H:%M:%S')).toBe('2025-03-14 09:30:00');
  });

  it('first non-blank, split into rows, top N per group', () => {
    const rows = [
      { g: 'x', a: null, b: 'B1', tags: 'red, green', n: 5 },
      { g: 'x', a: 'A2', b: 'B2', tags: null, n: null },
      { g: 'x', a: null, b: null, tags: 'blue', n: 7 },
      { g: 'y', a: 'A4', b: null, tags: '', n: 1 },
    ];
    expect(applyStep(rows, { kind: 'coalesce', columns: ['a', 'b'], into: 'ab' }).map((r) => r.ab)).toEqual(['B1', 'A2', null, 'A4']);
    expect(applyStep(rows, { kind: 'explode', column: 'tags', delimiter: ',' }).map((r) => r.tags)).toEqual(['red', 'green', null, 'blue', '']);
    const top = applyStep(rows, { kind: 'topN', groupBy: ['g'], n: 2, orderBy: 'n', descending: true });
    expect(top.map((r) => [r.g, r.n])).toEqual([['x', 7], ['x', 5], ['y', 1]]);
  });
});

describe('recipe steps: pipeline ops', () => {
  it('writes lenient python expressions and library ops', () => {
    expect(stepToOps({ kind: 'cast', column: 'amt', to: 'decimal' }, 'polars')).toEqual([
      { op: 'with_columns', python_expressions: { amt: expect.stringMatching(/^pl\.col\("amt"\)\.cast\(pl\.String\)\.str\.strip_chars\(\).*\.cast\(pl\.Float64, strict=False\)$/) } },
    ]);
    expect(stepToOps({ kind: 'topN', groupBy: ['g'], n: 3, orderBy: 'amt', descending: true }, 'polars')).toEqual([
      { op: 'sort', by: ['amt'], descending: true, nulls_last: true },
      { op: 'head_per_group', group_by: ['g'], n: 3 },
    ]);
    expect(stepToOps({ kind: 'explode', column: 'tags', delimiter: ',' }, 'polars')?.[1]).toEqual({ op: 'explode', columns: ['tags'] });
  });

  it('pandas has no split into rows; recipeToPipelineOps reports it', () => {
    const step: RecipeStep = { kind: 'explode', column: 'tags', delimiter: ';' };
    expect(stepToOps(step, 'pandas')).toBeNull();
    const base = recipeToPipelineOps({
      filters: [], dropDuplicates: false, dropNA: false, fillNAValue: '', groupByColumns: [], aggregations: {},
      sortColumns: [], sortAscending: true, columnRenames: { a: 'b' }, replaceOps: [], splitOps: [], caseWhenOps: [], concatOps: [],
      dateExtractOps: [], substringOps: [], numericOps: [], binOps: [], dedupeSubset: null, cumsumOps: [], fillDirectionOps: [],
      countMatchOps: [], windowOps: [], stringOperations: [], calculatedColumns: {}, columnsToDrop: [], selectedColumns: [],
      allColumns: [], pivotConfig: null, unpivotConfig: null, sampleConfig: null, limitRows: null,
      steps: [step, { kind: 'coalesce', columns: ['x', 'y'], into: 'xy' }],
    }, 'pandas');
    expect(base.unsupportedSteps).toEqual(['Split tags into rows']);
    // after the rename, in order
    expect(base.operations.map((o) => o.op)).toEqual(['rename', 'with_columns']);
  });

  it('skips incomplete steps everywhere', () => {
    const half: RecipeStep = { kind: 'coalesce', columns: ['x'], into: 'xy' };
    expect(stepToOps(half, 'polars')).toEqual([]);
    expect(applyStep([{ x: 1 }], half)).toEqual([{ x: 1 }]);
  });
});

describe('recipe steps: defaults read off the data', () => {
  const cols = ['name', 'signed', 'amount', 'tags', 'city', 'phone', 'mobile'];
  const rows = [
    { name: 'Ann', signed: '03/14/2025', amount: '12', tags: 'a, b', city: 'Boston', phone: null, mobile: '555' },
    { name: 'Bo', signed: '04/01/2025', amount: '7', tags: 'c', city: 'Boston', phone: '556', mobile: null },
    { name: 'Cy', signed: '12/31/2024', amount: '3', tags: 'd, e', city: 'Denver', phone: null, mobile: '557' },
    { name: 'Di', signed: '01/02/2025', amount: '9', tags: null, city: 'Denver', phone: '558', mobile: null },
  ];
  it('picks the right column for each kind', () => {
    expect(newStep('parseDate', cols, rows)).toEqual({ kind: 'parseDate', column: 'signed', format: '%m/%d/%Y', into: 'signed' });
    expect(newStep('cast', cols, rows)).toEqual({ kind: 'cast', column: 'amount', to: 'integer' });
    expect(newStep('explode', cols, rows)).toEqual({ kind: 'explode', column: 'tags', delimiter: ',' });
    expect(newStep('coalesce', cols, rows)).toMatchObject({ columns: ['phone', 'mobile'] });
    expect(newStep('topN', cols, rows)).toMatchObject({ groupBy: ['city'], orderBy: 'amount' });
  });
  it('leaves the column unpicked when nothing fits', () => {
    expect(newStep('parseDate', ['name'], [{ name: 'Ann' }])).toMatchObject({ column: '', into: '' });
  });
});

describe('recipe steps: warehouse SQL', () => {
  const base = {
    filters: [], dropDuplicates: false, dropNA: false, fillNAValue: '', groupByColumns: [], aggregations: {},
    sortColumns: [], sortAscending: true, columnRenames: {}, replaceOps: [], splitOps: [], caseWhenOps: [], concatOps: [],
    dateExtractOps: [], substringOps: [], numericOps: [], binOps: [], dedupeSubset: null, cumsumOps: [], fillDirectionOps: [],
    countMatchOps: [], windowOps: [], stringOperations: [], calculatedColumns: {}, columnsToDrop: [], selectedColumns: [],
    allColumns: ['g', 'a', 'b', 'amt'], pivotConfig: null, unpivotConfig: null, sampleConfig: null, limitRows: null,
  };
  it('writes coalesce, cast and top N per group; refuses the rest', () => {
    const { operations, unsupportedSteps } = recipeToWarehouseOps({
      ...base,
      steps: [
        { kind: 'coalesce', columns: ['a', 'b'], into: 'ab' },
        { kind: 'cast', column: 'amt', to: 'integer' },
        { kind: 'topN', groupBy: ['g'], n: 2, orderBy: 'amt', descending: true },
        { kind: 'explode', column: 'a', delimiter: ',' },
      ],
    }, 'duckdb');
    expect(operations[0]).toEqual({ op: 'with_columns', expressions: { ab: 'COALESCE("a", "b")' } });
    expect(operations[1].op).toBe('sql');
    expect(operations[1].sql).toContain('CAST(ROUND(TRY_CAST("amt" AS DOUBLE)) AS BIGINT) AS "amt"');
    expect(operations[2]).toEqual({ op: 'top_n_per_group', group_by: ['g'], sort_by: 'amt', n: 2 });
    expect(unsupportedSteps).toEqual(['Split a into rows']);
  });
});
