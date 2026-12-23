import { describe, expect, it } from 'vitest';
import { describeOp, isEditableOp, recipeToPipelineOps, type RecipeState } from './recipeOps';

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
    expect(describeOp({ op: 'sort', by: ['name'] })).toMatchObject({ label: 'Sort ASC', detail: 'name' });
    expect(isEditableOp({ op: 'join', right: { ref: 'a' } }, 'polars')).toBe(false);
    expect(isEditableOp({ op: 'coalesce', columns: ['a'] }, 'pandas')).toBe(false);
    expect(isEditableOp({ op: 'drop_nulls' }, 'pandas')).toBe(true);
  });
});
