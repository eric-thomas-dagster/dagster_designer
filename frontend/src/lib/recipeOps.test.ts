import { describe, expect, it } from 'vitest';
import { describeOp, friendlyStringStep, isEditableOp, recipeToPipelineOps, recipeToWarehouseOps, type RecipeState } from './recipeOps';

const empty: RecipeState = {
  filters: [], dropDuplicates: false, dropNA: false, fillNAValue: '', groupByColumns: [], aggregations: {},
  sortColumns: [], sortAscending: true, columnRenames: {}, replaceOps: [], splitOps: [], caseWhenOps: [], concatOps: [],
  dateExtractOps: [], substringOps: [], numericOps: [], binOps: [], dedupeSubset: null, cumsumOps: [], fillDirectionOps: [],
  countMatchOps: [], windowOps: [], stringOperations: [], calculatedColumns: {}, columnsToDrop: [], selectedColumns: [],
  allColumns: [], pivotConfig: null, unpivotConfig: null, sampleConfig: null, limitRows: null,
};

/** One of every step the editor offers, over columns name/city/amount/signed_up/tags. */
const everyStep: RecipeState = {
  ...empty,
  filters: [{ column: 'city', operator: 'not_equals', value: 'Nowhere' }, { column: 'amount', operator: 'greater_than', value: '0' }],
  dropDuplicates: true,
  fillNAValue: 'n/a',
  sortColumns: ['amount'], sortAscending: false,
  columnRenames: { name: 'full_name' },
  replaceOps: [{ column: 'city', find: 'St.', replace: 'Saint' }, { column: 'city', find: '/^\\s+/', replace: '' }],
  splitOps: [{ column: 'tags', delimiter: ';', into: 'tag1, tag2' }],
  caseWhenOps: [{ branches: [{ column: 'amount', operator: 'greater_than', value: '100', then: 'big' }, { column: 'city', operator: 'contains', value: 'york', then: 'ny' }], else: 'other', into: 'bucket' }],
  concatOps: [{ columns: 'full_name, city', separator: ' - ', into: 'label' }],
  dateExtractOps: [{ column: 'signed_up', part: 'year', into: 'year' }, { column: 'signed_up', part: 'dayofweek', into: 'dow' }],
  substringOps: [{ column: 'city', start: 1, length: 3, into: 'city3' }],
  numericOps: [{ column: 'amount', op: 'round', digits: 1, into: 'amount_r' }, { column: 'amount', op: 'ceil', digits: 0, into: 'amount_c' }],
  binOps: [{ column: 'amount', boundaries: '10,100', labels: 'low,mid,high', into: 'size' }],
  dedupeSubset: { subsetCols: 'full_name', keep: 'last' },
  cumsumOps: [{ column: 'amount', partitionBy: 'city', orderBy: 'signed_up', orderAsc: true, into: 'running' }],
  fillDirectionOps: [{ column: 'tags', direction: 'ffill', partitionBy: '', orderBy: 'signed_up' }],
  countMatchOps: [{ column: 'amount', operator: 'greater_than', value: '50', into: 'n_big', partitionBy: 'city' }],
  windowOps: [{ kind: 'dense_rank', orderBy: 'amount', partitionBy: '', orderAsc: false, into: 'rk' }],
  stringOperations: [{ column: 'city', operation: 'title' }, { column: 'full_name', operation: 'remove_punctuation' }],
  calculatedColumns: { double_amount: 'amount * 2' },
  columnsToDrop: ['tags'],
  selectedColumns: ['name', 'city', 'amount', 'signed_up'], allColumns: ['name', 'city', 'amount', 'signed_up', 'tags'],
  limitRows: 50,
};

describe('recipeToPipelineOps', () => {
  it('emits ops in preview order with library field names', () => {
    const { operations, unsupportedSteps } = recipeToPipelineOps(everyStep, 'polars');
    expect(unsupportedSteps).toEqual([]);
    const kinds = operations.map((o) => o.op);
    expect(kinds.slice(0, 5)).toEqual(['filter', 'filter', 'unique', 'fill_null', 'sort']);
    expect(kinds[kinds.length - 1]).toBe('limit');
    expect(operations.find((o) => o.op === 'sort')).toEqual({ op: 'sort', by: ['amount'], descending: true });
    expect(operations.find((o) => o.op === 'rename')).toEqual({ op: 'rename', mapping: { name: 'full_name' } });
    expect(operations.find((o) => o.op === 'drop')).toEqual({ op: 'drop', columns: ['tags'] });
    expect(operations.find((o) => o.op === 'unique' && o.subset)).toEqual({ op: 'unique', subset: ['full_name'], keep: 'last' });
    expect(operations[0].predicate).toBe(`COALESCE(lower(CAST("city" AS VARCHAR)), '') <> 'nowhere'`);
  });

  it('group by uses {out: {col, agg}} aggregations', () => {
    const { operations } = recipeToPipelineOps({ ...empty, groupByColumns: ['city'], aggregations: { amount: 'sum' } });
    expect(operations).toEqual([{ op: 'group_by', group_by: ['city'], aggregations: { amount: { col: 'amount', agg: 'sum' } } }]);
  });

  it('random and fraction samples become the sample op', () => {
    const r = recipeToPipelineOps({ ...empty, sampleConfig: { n: null, fraction: 0.1, random: true } });
    expect(r.unsupportedSteps).toEqual([]);
    expect(r.operations).toEqual([{ op: 'sample', fraction: 0.1 }]);
    expect(recipeToPipelineOps({ ...empty, sampleConfig: { n: 7, fraction: null, random: true } }).operations).toEqual([{ op: 'sample', n: 7 }]);
    expect(recipeToPipelineOps({ ...empty, sampleConfig: { n: null, fraction: 0.5, random: false } }).operations).toEqual([{ op: 'sample', fraction: 0.5, random: false }]);
    expect(recipeToPipelineOps({ ...empty, sampleConfig: { n: 5, fraction: null, random: false } }).operations).toEqual([{ op: 'limit', n: 5 }]);
  });

  it('writes pandas expressions for pandas_pipeline', () => {
    const { operations } = recipeToPipelineOps({ ...empty, stringOperations: [{ column: 'city', operation: 'trim' }] }, 'pandas');
    expect(operations).toEqual([{ op: 'with_columns', python_expressions: { city: `df["city"].astype('string').str.strip()` } }]);
  });

  it('covers every step type without gaps', () => {
    for (const engine of ['pandas', 'polars'] as const) {
      const { operations } = recipeToPipelineOps(everyStep, engine);
      expect(operations.length).toBe(28);
      expect(operations.filter((o) => o.op === 'with_columns').length).toBe(18);
    }
  });
});

describe('existing ops', () => {
  it('labels and editability', () => {
    expect(describeOp({ op: 'sort', by: ['name'] })).toMatchObject({ label: 'Sort by name', detail: 'A to Z, low to high' });
    // An imported change says what it does, and which tool it was.
    expect(describeOp({ op: 'sql', sql: 'SELECT 1', label: '48 Sort: winner first' })).toMatchObject({ label: 'Winner first', detail: 'SELECT 1', from: '48 Sort' });
    expect(describeOp({ op: 'unique', label: '7 Unique' })).toMatchObject({ label: 'Drop duplicates', from: '7 Unique' });
    expect(describeOp({ op: 'surrogate_key', column: '_target', label: '67 Find Nearest: target order' })).toMatchObject({ label: 'Number the rows', from: '67 Find Nearest' });
    expect(describeOp({ op: 'sql', sql: 'SELECT 1', label: '67 Find Nearest: keep the closest warehouse' }).label).toBe('Keep the closest warehouse');
    expect(describeOp({ op: 'join', how: 'cross', right: { ref: 'add_warehouse_points' } }).label).toBe('Pair with every row of “Add warehouse points”');
    expect(describeOp({ op: 'join', how: 'inner', right: { ref: 'a_b' }, on_columns: ['Store'] })).toMatchObject({ label: 'Join with “A b”', detail: 'by Store' });
    expect(describeOp({ op: 'sql', sql: 'SELECT 1', label: 'My own words' }).label).toBe('My own words');
    expect(isEditableOp({ op: 'join', right: { ref: 'a' } }, 'polars')).toBe(false);
    expect(isEditableOp({ op: 'coalesce', columns: ['a'] }, 'pandas')).toBe(false);
    expect(isEditableOp({ op: 'drop_nulls' }, 'pandas')).toBe(true);
  });
});

describe('recipeToWarehouseOps', () => {
  const cols = ['name', 'city', 'amount'];

  it('writes library SQL ops for the dialect, in preview order', () => {
    const { operations, unsupportedSteps } = recipeToWarehouseOps({
      ...empty, allColumns: cols, selectedColumns: cols,
      filters: [{ column: 'city', operator: 'equals', value: "O'Hare" }, { column: 'amount', operator: 'greater_than', value: '10' }],
      dropDuplicates: true, sortColumns: ['amount'], sortAscending: false, limitRows: 5,
    }, 'duckdb');
    expect(unsupportedSteps).toEqual([]);
    expect(operations).toEqual([
      { op: 'filter', predicate: `LOWER(CAST("city" AS VARCHAR)) = 'o''hare'` },
      { op: 'filter', predicate: `TRY_CAST("amount" AS DOUBLE) > 10` },
      { op: 'distinct' },
      { op: 'sort', by: ['amount'], descending: true },
      { op: 'limit', n: 5 },
    ]);
  });

  it('quotes and casts per dialect', () => {
    const f = (d: Parameters<typeof recipeToWarehouseOps>[1]) =>
      recipeToWarehouseOps({ ...empty, filters: [{ column: 'amount', operator: 'greater_than', value: '1' }] }, d).operations[0].predicate;
    expect(f('postgres')).toBe(`CAST("amount" AS DOUBLE PRECISION) > 1`);
    expect(f('snowflake')).toBe(`TRY_TO_DOUBLE(TO_VARCHAR("amount")) > 1`);
    expect(f('bigquery')).toBe('SAFE_CAST(`amount` AS FLOAT64) > 1');
    expect(f('mssql')).toBe('TRY_CAST([amount] AS FLOAT) > 1');
  });

  it('renames and in-place changes become one projection; new columns use with_columns', () => {
    const { operations, unsupportedSteps } = recipeToWarehouseOps({
      ...empty, allColumns: cols, selectedColumns: cols,
      columnRenames: { name: 'full_name' },
      stringOperations: [{ column: 'city', operation: 'upper' }],
      calculatedColumns: { double_amount: 'amount * 2' },
    }, 'duckdb');
    expect(unsupportedSteps).toEqual([]);
    expect(operations).toEqual([
      { op: 'sql', sql: `SELECT "name" AS "full_name", "city", "amount" FROM <<self>>` },
      { op: 'sql', sql: `SELECT "full_name", UPPER(CAST("city" AS VARCHAR)) AS "city", "amount" FROM <<self>>` },
      { op: 'with_columns', expressions: { double_amount: 'amount * 2' } },
    ]);
  });

  it('group by uses {out: {col, agg}}; drop and keep columns become select', () => {
    expect(recipeToWarehouseOps({ ...empty, groupByColumns: ['city'], aggregations: { amount: 'sum' } }, 'postgres').operations)
      .toEqual([{ op: 'group_by', group_by: ['city'], aggregations: { amount: { col: 'amount', agg: 'sum' } } }]);
    expect(recipeToWarehouseOps({ ...empty, allColumns: cols, selectedColumns: cols, columnsToDrop: ['city'] }, 'postgres').operations)
      .toEqual([{ op: 'select', columns: ['name', 'amount'] }]);
    expect(recipeToWarehouseOps({ ...empty, columnsToDrop: ['city'] }, 'snowflake').operations).toEqual([{ op: 'drop', columns: ['city'] }]);
  });

  it('writes samples as the sample op (first-N stays limit; MySQL and Redshift take n only)', () => {
    const sample = (sampleConfig: any, d: any = 'duckdb') => recipeToWarehouseOps({ ...empty, sampleConfig }, d);
    expect(sample({ n: 3, fraction: null, random: false }).operations).toEqual([{ op: 'limit', n: 3 }]);
    expect(sample({ n: 3, fraction: null, random: true }).operations).toEqual([{ op: 'sample', n: 3 }]);
    expect(sample({ n: null, fraction: 0.2, random: true }).operations).toEqual([{ op: 'sample', fraction: 0.2 }]);
    expect(sample({ n: null, fraction: 0.2, random: false }).operations).toEqual([{ op: 'sample', fraction: 0.2, random: false }]);
    expect(sample({ n: 3, fraction: null, random: true }, 'mysql').operations).toEqual([{ op: 'sample', n: 3 }]);
    const r = sample({ n: null, fraction: 0.2, random: true }, 'redshift');
    expect(r.operations).toEqual([]);
    expect(r.unsupportedSteps).toEqual(['Sample a fraction of rows']);
  });

  it('ranks with the library rank op', () => {
    const { operations } = recipeToWarehouseOps({ ...empty, allColumns: cols, selectedColumns: cols,
      windowOps: [{ kind: 'dense_rank', orderBy: 'amount', partitionBy: 'city', orderAsc: false, into: 'rk' }] }, 'duckdb');
    expect(operations).toEqual([{ op: 'rank', order_by: ['amount'], method: 'dense_rank', ascending: false, output_column: 'rk', group_by: ['city'] }]);
  });

  it('lists steps SQL cannot express portably', () => {
    const r = recipeToWarehouseOps({
      ...empty, allColumns: cols, selectedColumns: cols, fillNAValue: '0',
      fillDirectionOps: [{ column: 'city', direction: 'ffill', partitionBy: '', orderBy: 'amount' }],
      pivotConfig: { index: 'name', columns: 'city', values: 'amount', aggfunc: 'sum' },
      aggregations: { amount: 'first' },
    }, 'duckdb');
    expect(r.unsupportedSteps).toEqual(['Fill blanks', 'First / last value of a group', 'Fill down / up', 'Pivot']);
    // Without known columns an in-place change can't be projected.
    expect(recipeToWarehouseOps({ ...empty, columnRenames: { a: 'b' } }, 'duckdb').unsupportedSteps).toEqual(['Rename columns']);
    expect(recipeToWarehouseOps({ ...empty, stringOperations: [{ column: 'a', operation: 'title' }] }, 'duckdb').unsupportedSteps).toEqual(['Title Case']);
  });

  it('covers every step type for duckdb', () => {
    const { operations, unsupportedSteps } = recipeToWarehouseOps(everyStep, 'duckdb');
    // fill blanks, a regex replace, fill down and Title Case (DuckDB has no INITCAP) have no portable SQL.
    expect(unsupportedSteps).toEqual(['Fill blanks', 'Replace with a pattern', 'Fill down / up', 'Title Case']);
    expect(operations.every((o) => typeof o.op === 'string')).toBe(true);
    expect(operations[operations.length - 1]).toEqual({ op: 'limit', n: 50 });
  });
});

describe('warehouse ops', () => {
  it('labels and editability', () => {
    expect(isEditableOp({ op: 'top_n', sort_by: 'x', n: 3 }, 'warehouse')).toBe(true);
    expect(isEditableOp({ op: 'join', right: 't', how: 'left' }, 'warehouse')).toBe(false);
    expect(isEditableOp({ op: 'unique' }, 'warehouse')).toBe(false);
    expect(describeOp({ op: 'top_n', sort_by: 'revenue', n: 5 })).toMatchObject({ label: 'Top 5', detail: 'by revenue' });
    expect(describeOp({ op: 'lookup', right: 'dim.customers' })).toMatchObject({ label: 'Look up', detail: 'in dim.customers' });
  });

  it('turns Sentence case into code for every engine, and labels text_case ops', () => {
    const steps = { ...empty, stringOperations: [{ column: 'name', operation: 'sentence' }] };
    expect(JSON.stringify(recipeToPipelineOps(steps, 'polars').operations)).toContain('str.slice(1).str.to_lowercase()');
    expect(JSON.stringify(recipeToPipelineOps(steps, 'pandas').operations)).toContain('.str[1:].str.lower()');
    const wh = recipeToWarehouseOps({ ...steps, allColumns: ['name', 'n'], selectedColumns: ['name', 'n'] }, 'duckdb');
    expect(wh.unsupportedSteps).toEqual([]);
    expect(JSON.stringify(wh.operations)).toContain('LOWER(SUBSTR(');
    expect(describeOp({ op: 'text_case', columns: ['name'], case: 'sentence' })).toMatchObject({ label: 'Sentence case', detail: 'name' });
    expect(isEditableOp({ op: 'text_case', columns: ['name'], case: 'upper' }, 'polars')).toBe(true);
  });
});

describe('friendlyStringStep', () => {
  it('names the text steps Designer writes, for polars and pandas', () => {
    expect(friendlyStringStep('region', 'pl.col("region").cast(pl.String).str.to_titlecase()')).toBe('Title Case region');
    expect(friendlyStringStep('region', 'df["region"].astype(str).str.title()')).toBe('Title Case region');
    expect(friendlyStringStep('name', 'pl.col("name").cast(pl.String).str.strip_chars()')).toBe('Trim spaces in name');
    expect(friendlyStringStep('c', 'pl.col("c").cast(pl.String).str.to_uppercase()')).toBe('UPPER CASE c');
    expect(friendlyStringStep('c', 'pl.concat_str([pl.col("c").cast(pl.String).str.slice(0, 1).str.to_uppercase(), pl.col("c").cast(pl.String).str.slice(1).str.to_lowercase()])')).toBe('Sentence case c');
  });
  it('keeps the code for anything else', () => {
    expect(friendlyStringStep('total', 'pl.col("price") * pl.col("qty")')).toBeNull();
    expect(friendlyStringStep('b', 'pl.col("a").str.to_titlecase()')).toBeNull();
  });
  it('labels a saved Title Case step in the recipe panel', () => {
    expect(describeOp({ op: 'with_columns', python_expressions: { region: 'pl.col("region").cast(pl.String).str.to_titlecase()' } }).label).toBe('Title Case region');
  });
});
