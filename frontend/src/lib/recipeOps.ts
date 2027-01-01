/**
 * Recipes are pipeline operations.
 *
 * The Transform editor (DataPreviewModal) keeps its steps as a set of typed lists (filters, renames, split ops, ...)
 * and previews them in one fixed order. Saving turns them into the ordered `operations:` list of a polars_pipeline
 * (new assets) or of the pandas_pipeline / polars_pipeline being edited -- the same vocabulary the AI planners and
 * the starter projects write, from Eric's component library. Ops are emitted in exactly the order the preview applies
 * the steps, so a run gives what the preview showed.
 *
 * Field names follow each component's README / component.py (filter.predicate, with_columns.expressions /
 * python_expressions, group_by.{group_by, aggregations: {out: {col, agg}}}, sort.{by, descending}, unique.{subset,
 * keep}, ...). Filters and calculated columns are SQL (DuckDB for pandas, polars-SQL for polars) and written so both
 * dialects accept them; derived columns use python_expressions, written per engine (pandas: `df` / `pd`, polars:
 * `pl`), because the two SQL dialects differ too much for string, date and window functions.
 *
 * `unsupportedSteps` names steps an engine can't run (e.g. "Split into rows" on pandas_pipeline, which has no explode
 * op); the editor refuses to save those rather than dropping them.
 *
 * Upstreams that live in a warehouse (dbt models, SQL transforms, other warehouse_pipelines) get a warehouse_pipeline
 * instead: recipeToWarehouseOps() writes the same steps as SQL ops for the warehouse's dialect, run in the warehouse.
 * Steps SQL can't express portably there are listed in `unsupportedSteps`, and those recipes keep the old
 * SqlTransformerComponent.
 */

import { stepTitle } from './stepTitle';
import { createdColumn, describeStep, isComplete, stepToOps, type RecipeStep } from './recipeSteps';

export type PipelineEngine = 'pandas' | 'polars' | 'warehouse';
/** warehouse_pipeline's dialects (component.py _SUPPORTED_DIALECTS; 'postgresql' is written 'postgres'). */
export type WarehouseDialect = 'duckdb' | 'postgres' | 'snowflake' | 'bigquery' | 'redshift' | 'databricks' | 'mssql' | 'mysql';
export type PipelineOp = { op: string; [field: string]: any };

export interface FilterCond { column: string; operator: string; value: string }

/** Everything the editor's preview applies, in the editor's own shapes. */
export interface RecipeState {
  filters: FilterCond[];
  dropDuplicates: boolean;
  dropNA: boolean;
  fillNAValue: string;
  groupByColumns: string[];
  aggregations: Record<string, string>;
  sortColumns: string[];
  sortAscending: boolean;
  columnRenames: Record<string, string>;
  replaceOps: Array<{ column: string; find: string; replace: string }>;
  splitOps: Array<{ column: string; delimiter: string; into: string }>;
  caseWhenOps: Array<{ branches: Array<{ column: string; operator: string; value: string; then: string }>; else: string; into: string }>;
  concatOps: Array<{ columns: string; separator: string; into: string }>;
  dateExtractOps: Array<{ column: string; part: string; into: string }>;
  substringOps: Array<{ column: string; start: number; length: number | null; into: string }>;
  numericOps: Array<{ column: string; op: string; digits: number; into: string }>;
  binOps: Array<{ column: string; boundaries: string; labels: string; into: string }>;
  dedupeSubset: { subsetCols: string; keep: 'first' | 'last' } | null;
  cumsumOps: Array<{ column: string; partitionBy: string; orderBy: string; orderAsc: boolean; into: string }>;
  fillDirectionOps: Array<{ column: string; direction: 'ffill' | 'bfill'; partitionBy: string; orderBy: string }>;
  countMatchOps: Array<{ column: string; operator: string; value: string; into: string; partitionBy: string }>;
  windowOps: Array<{ kind: string; orderBy: string; partitionBy: string; orderAsc: boolean; into: string }>;
  stringOperations: Array<{ column: string; operation: string }>;
  calculatedColumns: Record<string, string>;
  columnsToDrop: string[];
  /** The columns the user kept ticked, and every column the step data had (selection is a step only when some are unticked). */
  selectedColumns: string[];
  allColumns: string[];
  pivotConfig: Record<string, any> | null;
  unpivotConfig: Record<string, any> | null;
  sampleConfig: { n: number | null; fraction: number | null; random: boolean } | null;
  limitRows: number | null;
  /** Newer steps, kept in the order the user added them (see recipeSteps.ts); applied right after renames. */
  steps?: RecipeStep[];
  /** The previewed output columns, in display order, when the user reordered columns (emitted as a final select). */
  orderedOutputColumns?: string[] | null;
}

// ---------- literals ----------

const sqlStr = (s: string) => `'${String(s).replace(/'/g, "''")}'`;
const sqlId = (s: string) => `"${String(s).replace(/"/g, '""')}"`;
/** JSON string literals are valid Python string literals. */
const py = (s: string) => JSON.stringify(String(s));
const csv = (s: string | undefined | null) => (s || '').split(',').map((x) => x.trim()).filter(Boolean);
const isNum = (s: string) => s.trim() !== '' && !isNaN(Number(s));

// ---------- per-engine expression builders ----------

const strCol = (e: PipelineEngine, c: string) => (e === 'polars' ? `pl.col(${py(c)}).cast(pl.String)` : `df[${py(c)}].astype('string')`);
const numCol = (e: PipelineEngine, c: string) =>
  e === 'polars' ? `pl.col(${py(c)}).cast(pl.Float64, strict=False)` : `pd.to_numeric(df[${py(c)}], errors='coerce')`;

/** A boolean expression with the preview's semantics: text compares ignore case, > and < compare numbers. */
function predicate(e: PipelineEngine, column: string, operator: string, value: string): string {
  const v = (value ?? '').trim();
  const lower = e === 'polars' ? `${strCol(e, column)}.str.to_lowercase()` : `${strCol(e, column)}.str.lower()`;
  const fill = (x: string) => (e === 'polars' ? `(${x}).fill_null(False)` : `(${x}).fillna(False).astype('bool')`);
  switch (operator) {
    case 'equals': return fill(`${lower} == ${py(v.toLowerCase())}`);
    case 'not_equals': return e === 'polars' ? `(${lower} != ${py(v.toLowerCase())}).fill_null(True)` : `(${lower} != ${py(v.toLowerCase())}).fillna(True).astype('bool')`;
    case 'contains': return fill(e === 'polars' ? `${lower}.str.contains(${py(v.toLowerCase())}, literal=True)` : `${lower}.str.contains(${py(v.toLowerCase())}, regex=False)`);
    case 'greater_than': return fill(`${numCol(e, column)} > ${Number(v)}`);
    case 'less_than': return fill(`${numCol(e, column)} < ${Number(v)}`);
    default: return e === 'polars' ? 'pl.lit(False)' : `pd.Series(False, index=df.index)`;
  }
}

/** SQL WHERE text both DuckDB (pandas_pipeline) and polars-SQL accept. */
function sqlPredicate(f: FilterCond): string {
  const v = (f.value ?? '').trim();
  const lowered = `lower(CAST(${sqlId(f.column)} AS VARCHAR))`;
  switch (f.operator) {
    case 'equals': return `${lowered} = ${sqlStr(v.toLowerCase())}`;
    case 'not_equals': return `COALESCE(${lowered}, '') <> ${sqlStr(v.toLowerCase())}`;
    case 'contains': return `${lowered} LIKE ${sqlStr(`%${v.toLowerCase()}%`)}`;
    case 'not_contains': return `COALESCE(${lowered}, '') NOT LIKE ${sqlStr(`%${v.toLowerCase()}%`)}`;
    case 'greater_than': return isNum(v) ? `TRY_CAST(${sqlId(f.column)} AS DOUBLE) > ${Number(v)}` : `${sqlId(f.column)} > ${sqlStr(v)}`;
    case 'less_than': return isNum(v) ? `TRY_CAST(${sqlId(f.column)} AS DOUBLE) < ${Number(v)}` : `${sqlId(f.column)} < ${sqlStr(v)}`;
    default: return 'TRUE';
  }
}

function overClause(e: PipelineEngine, partitionBy: string[], orderBy?: string, descending = false): string {
  if (e !== 'polars') return '';
  const parts: string[] = [];
  if (partitionBy.length) parts.push(`partition_by=${JSON.stringify(partitionBy)}`);
  if (orderBy) parts.push(`order_by=${py(orderBy)}`);
  if (orderBy && descending) parts.push('descending=True');
  return parts.length ? `.over(${parts.join(', ')})` : '';
}

const pandasGroupKeys = (cols: string[]) => `[${cols.map((c) => `df[${py(c)}]`).join(', ')}]`;
const pandasSortedIndex = (orderBy: string, asc: boolean) => `df.sort_values([${py(orderBy)}], ascending=${asc ? 'True' : 'False'}, kind='stable').index`;

const withPy = (name: string, code: string): PipelineOp => ({ op: 'with_columns', python_expressions: { [name]: code } });

const PUNCTUATION = String.raw`[^\w\s]|_`;

export function stringOpExpr(e: PipelineEngine, column: string, operation: string): string | null {
  const s = strCol(e, column);
  const polars: Record<string, string> = {
    upper: `${s}.str.to_uppercase()`, lower: `${s}.str.to_lowercase()`, title: `${s}.str.to_titlecase()`,
    sentence: `pl.concat_str([${s}.str.slice(0, 1).str.to_uppercase(), ${s}.str.slice(1).str.to_lowercase()])`,
    trim: `${s}.str.strip_chars()`, remove_punctuation: `${s}.str.replace_all(${py(PUNCTUATION)}, "")`,
  };
  const pandas: Record<string, string> = {
    upper: `${s}.str.upper()`, lower: `${s}.str.lower()`, title: `${s}.str.title()`,
    sentence: `${s}.str[:1].str.upper() + ${s}.str[1:].str.lower()`,
    trim: `${s}.str.strip()`, remove_punctuation: `${s}.str.replace(${py(PUNCTUATION)}, "", regex=True)`,
  };
  return (e === 'polars' ? polars : pandas)[operation] ?? null;
}

function binLabel(bounds: number[], labels: string[], idx: number): string {
  return labels[idx] ?? (idx === 0 ? `≤${bounds[0]}` : idx === bounds.length ? `>${bounds[bounds.length - 1]}` : `${bounds[idx - 1]}-${bounds[idx]}`);
}

const AGG_SQL: Record<string, string> = { sum: 'SUM', count: 'COUNT', mean: 'AVG', min: 'MIN', max: 'MAX', first: 'FIRST', last: 'LAST' };

export interface RecipeConversion {
  operations: PipelineOp[];
  /** Steps no pipeline op can express (the editor falls back to the old component for them). */
  unsupportedSteps: string[];
}

/** The editor's steps as pipeline ops, in the order the preview applies them. */
export function recipeToPipelineOps(s: RecipeState, engine: PipelineEngine = 'polars'): RecipeConversion {
  const ops: PipelineOp[] = [];
  const unsupportedSteps: string[] = [];
  const e = engine;
  const rename = (c: string) => s.columnRenames[c] || c;

  // 1. filters -- one op per filter, like the recipe shows them
  s.filters.forEach((f) => {
    if (!f.column || !(f.value ?? '').trim()) return;
    ops.push({ op: 'filter', predicate: sqlPredicate(f) });
  });
  // 2-4. rows
  if (s.dropDuplicates) ops.push({ op: 'unique' });
  if (s.dropNA) ops.push({ op: 'drop_nulls' });
  if (s.fillNAValue) ops.push({ op: 'fill_null', value: isNum(s.fillNAValue) ? Number(s.fillNAValue) : s.fillNAValue });
  // 5. group by / aggregate
  const aggEntries = Object.entries(s.aggregations);
  if (s.groupByColumns.length > 0 && aggEntries.length > 0) {
    ops.push({
      op: 'group_by', group_by: [...s.groupByColumns],
      aggregations: Object.fromEntries(aggEntries.map(([col, agg]) => [col, { col, agg }])),
    });
  } else if (s.groupByColumns.length > 0) {
    ops.push({ op: 'select', columns: [...s.groupByColumns] }, { op: 'unique' });
  } else if (aggEntries.length > 0) {
    const cols = aggEntries.map(([col, agg]) => `${agg === 'count' ? 'COUNT(*)' : `${AGG_SQL[agg] ?? agg.toUpperCase()}(${sqlId(col)})`} AS ${sqlId(col)}`);
    ops.push({ op: 'sql', sql: `SELECT ${cols.join(', ')} FROM self` });
  }
  // 6. sort
  if (s.sortColumns.length > 0) {
    ops.push(s.sortAscending ? { op: 'sort', by: [...s.sortColumns] } : { op: 'sort', by: [...s.sortColumns], descending: true });
  }
  // 7. rename
  if (Object.keys(s.columnRenames).length > 0) ops.push({ op: 'rename', mapping: { ...s.columnRenames } });
  // 7b. the ordered steps (change type, parse dates, first non-blank, split into rows, top N per group)
  (s.steps || []).forEach((step) => {
    const stepOps = stepToOps(step, e);
    if (stepOps === null) unsupportedSteps.push(describeStep(step).label);
    else ops.push(...stepOps);
  });
  // 8. replace
  s.replaceOps.forEach((r) => {
    if (!r.column || !r.find) return;
    const regex = r.find.startsWith('/') && r.find.lastIndexOf('/') > 0;
    const src = strCol(e, r.column);
    let code: string;
    if (regex) {
      const last = r.find.lastIndexOf('/');
      const pattern = r.find.slice(1, last);
      const ci = r.find.slice(last + 1).includes('i');
      code = e === 'polars'
        ? `${src}.str.replace_all(${py((ci ? '(?i)' : '') + pattern)}, ${py(r.replace)})`
        : `${src}.str.replace(${py(pattern)}, ${py(r.replace)}, regex=True${ci ? ', case=False' : ''})`;
    } else {
      code = e === 'polars'
        ? `${src}.str.replace_all(${py(r.find)}, ${py(r.replace)}, literal=True)`
        : `${src}.str.replace(${py(r.find)}, ${py(r.replace)}, regex=False)`;
    }
    ops.push(withPy(r.column, code));
  });
  // 9. split
  s.splitOps.forEach((sp) => {
    const targets = csv(sp.into);
    if (!sp.column || !sp.delimiter || targets.length === 0) return;
    const src = strCol(e, sp.column);
    ops.push({
      op: 'with_columns',
      python_expressions: Object.fromEntries(targets.map((t, i) => [t, e === 'polars'
        ? `${src}.str.split(${py(sp.delimiter)}).list.get(${i}, null_on_oob=True)`
        : `${src}.str.split(${py(sp.delimiter)}, regex=False).str[${i}]`])),
    });
  });
  // 10. case-when
  s.caseWhenOps.forEach((cw) => {
    const branches = cw.branches.filter((b) => b.column);
    if (!cw.into || branches.length === 0) return;
    let code: string;
    if (e === 'polars') {
      code = branches.map((b, i) => `${i === 0 ? 'pl.when' : '.when'}(${predicate(e, b.column, b.operator, b.value)}).then(pl.lit(${py(b.then)}))`).join('')
        + `.otherwise(pl.lit(${py(cw.else ?? '')}))`;
    } else {
      // Applied last-to-first so the first matching branch wins, like CASE WHEN.
      code = `pd.Series(${py(cw.else ?? '')}, index=df.index, dtype='object')`
        + [...branches].reverse().map((b) => `.mask(${predicate(e, b.column, b.operator, b.value)}, ${py(b.then)})`).join('');
    }
    ops.push(withPy(cw.into, code));
  });
  // 11. concat
  s.concatOps.forEach((c) => {
    const cols = csv(c.columns);
    if (!c.into || cols.length === 0) return;
    const code = e === 'polars'
      ? `pl.concat_str([${cols.map((x) => `${strCol(e, x)}.fill_null("")`).join(', ')}], separator=${py(c.separator ?? '')})`
      : cols.map((x) => `${strCol(e, x)}.fillna("")`).join(` + ${py(c.separator ?? '')} + `);
    ops.push(withPy(c.into, code));
  });
  // 12. date extract (day of week: Sunday = 0, like the preview)
  s.dateExtractOps.forEach((d) => {
    if (!d.column || !d.into) return;
    const dt = e === 'polars' ? `${strCol(e, d.column)}.str.to_datetime(strict=False)` : `pd.to_datetime(df[${py(d.column)}], errors='coerce')`;
    const part: Record<string, string> = e === 'polars'
      ? { year: '.dt.year()', month: '.dt.month()', day: '.dt.day()', hour: '.dt.hour()', dayofweek: '.dt.weekday() % 7' }
      : { year: '.dt.year', month: '.dt.month', day: '.dt.day', hour: '.dt.hour', dayofweek: '.dt.dayofweek' };
    let code = `${dt}${part[d.part] ?? part.year}`;
    if (e === 'pandas' && d.part === 'dayofweek') code = `(${code} + 1) % 7`;
    if (e === 'polars' && d.part === 'dayofweek') code = `(${dt}.dt.weekday() % 7)`;
    ops.push(withPy(d.into, code));
  });
  // 13. substring (start is 1-based in the editor)
  s.substringOps.forEach((sub) => {
    if (!sub.column || !sub.into) return;
    const start = Math.max(0, (sub.start || 1) - 1);
    const hasLen = sub.length !== null && sub.length !== undefined;
    const code = e === 'polars'
      ? `${strCol(e, sub.column)}.str.slice(${start}${hasLen ? `, ${sub.length}` : ''})`
      : `${strCol(e, sub.column)}.str.slice(${start}${hasLen ? `, ${start + (sub.length as number)}` : ''})`;
    ops.push(withPy(sub.into, code));
  });
  // 14. numeric
  s.numericOps.forEach((n) => {
    if (!n.column || !n.into) return;
    const x = numCol(e, n.column);
    const digits = Math.max(0, n.digits ?? 0);
    const code = e === 'polars'
      ? ({ floor: `${x}.floor()`, ceil: `${x}.ceil()`, abs: `${x}.abs()` } as Record<string, string>)[n.op] ?? `${x}.round(${digits})`
      : ({ floor: `(${x} // 1)`, ceil: `(-((-${x}) // 1))`, abs: `${x}.abs()` } as Record<string, string>)[n.op] ?? `${x}.round(${digits})`;
    ops.push(withPy(n.into, code));
  });
  // 15a. bin
  s.binOps.forEach((b) => {
    const bounds = csv(b.boundaries).map(Number).filter((n) => !isNaN(n));
    if (!b.column || !b.into || bounds.length === 0) return;
    const labels = csv(b.labels);
    const x = numCol(e, b.column);
    let code: string;
    if (e === 'polars') {
      code = `pl.when(${x}.is_null()).then(pl.lit(None, dtype=pl.String))`
        + bounds.map((bd, i) => `.when(${x} <= ${bd}).then(pl.lit(${py(binLabel(bounds, labels, i))}))`).join('')
        + `.otherwise(pl.lit(${py(binLabel(bounds, labels, bounds.length))}))`;
    } else {
      const edges = [-1e308, ...bounds, 1e308];
      const names = edges.slice(1).map((_, i) => binLabel(bounds, labels, i));
      code = `pd.cut(${x}, bins=${JSON.stringify(edges)}, labels=${JSON.stringify(names)}, right=True).astype('object')`;
    }
    ops.push(withPy(b.into, code));
  });
  // 15b. dedupe on some columns
  if (s.dedupeSubset && csv(s.dedupeSubset.subsetCols).length > 0) {
    ops.push({ op: 'unique', subset: csv(s.dedupeSubset.subsetCols), keep: s.dedupeSubset.keep });
  }
  // 15c. running total
  s.cumsumOps.forEach((c) => {
    if (!c.column || !c.into || !c.orderBy) return;
    const parts = csv(c.partitionBy);
    const code = e === 'polars'
      ? `${numCol(e, c.column)}.fill_null(0).cum_sum()${overClause(e, parts, c.orderBy, !c.orderAsc)}`
      : `${numCol(e, c.column)}.fillna(0).loc[${pandasSortedIndex(c.orderBy, c.orderAsc)}]`
        + (parts.length ? `.groupby(${pandasGroupKeys(parts)}).cumsum()` : '.cumsum()') + '.reindex(df.index)';
    ops.push(withPy(c.into, code));
  });
  // 15d. fill down / up
  s.fillDirectionOps.forEach((f) => {
    if (!f.column || !f.orderBy) return;
    const parts = csv(f.partitionBy);
    const fn = f.direction === 'bfill' ? (e === 'polars' ? 'backward_fill' : 'bfill') : (e === 'polars' ? 'forward_fill' : 'ffill');
    const code = e === 'polars'
      ? `pl.col(${py(f.column)}).${fn}()${overClause(e, parts, f.orderBy)}`
      : `df[${py(f.column)}].loc[${pandasSortedIndex(f.orderBy, true)}]`
        + (parts.length ? `.groupby(${pandasGroupKeys(parts)}).${fn}()` : `.${fn}()`) + '.reindex(df.index)';
    ops.push(withPy(f.column, code));
  });
  // 15. count matching
  s.countMatchOps.forEach((c) => {
    if (!c.column || !c.into || !(c.value ?? '').trim()) return;
    const parts = csv(c.partitionBy);
    const pred = predicate(e, c.column, c.operator, c.value);
    const code = e === 'polars'
      ? `${pred}.cast(pl.Int64).sum()${overClause(e, parts)}`
      : `${pred}.astype('int64').groupby(${parts.length ? pandasGroupKeys(parts) : 'pd.Series(0, index=df.index)'}).transform('sum')`;
    ops.push(withPy(c.into, code));
  });
  // 16. rank / row number
  s.windowOps.forEach((w) => {
    if (!w.orderBy || !w.into) return;
    const parts = csv(w.partitionBy);
    const method = w.kind === 'row_number' ? (e === 'polars' ? 'ordinal' : 'first') : w.kind === 'dense_rank' ? 'dense' : 'min';
    const code = e === 'polars'
      ? `pl.col(${py(w.orderBy)}).rank(method=${py(method)}, descending=${w.orderAsc ? 'False' : 'True'}).cast(pl.Int64)${overClause(e, parts)}`
      : `${parts.length ? `df.groupby(${JSON.stringify(parts)})[${py(w.orderBy)}]` : `df[${py(w.orderBy)}]`}.rank(method=${py(method)}, ascending=${w.orderAsc ? 'True' : 'False'}).astype('Int64')`;
    ops.push(withPy(w.into, code));
  });
  // 17. text cleanup, one op per step
  s.stringOperations.forEach((so) => {
    const code = stringOpExpr(e, so.column, so.operation);
    if (code) ops.push(withPy(so.column, code));
  });
  // 18. calculated columns (SQL arithmetic both engines understand)
  Object.entries(s.calculatedColumns).forEach(([name, expr]) => {
    if (name && expr) ops.push({ op: 'with_columns', expressions: { [name]: expr } });
  });
  // 19. drop columns (picked by their original names, dropped after renames)
  if (s.columnsToDrop.length > 0) {
    ops.push({ op: 'drop', columns: Array.from(new Set(s.columnsToDrop.map(rename))) });
  }
  // 19b. keep only the ticked columns (+ columns the steps created)
  const grouped = s.groupByColumns.length > 0 || aggEntries.length > 0;
  if (!grouped && s.selectedColumns.length > 0 && s.selectedColumns.length < s.allColumns.length) {
    const dropped = new Set(s.columnsToDrop.map(rename));
    const kept = s.allColumns.filter((c) => s.selectedColumns.includes(c)).map(rename);
    const created = [
      ...Object.keys(s.calculatedColumns),
      ...s.splitOps.flatMap((o) => csv(o.into)),
      ...[...s.caseWhenOps, ...s.concatOps, ...s.dateExtractOps, ...s.substringOps, ...s.numericOps, ...s.binOps,
        ...s.cumsumOps, ...s.countMatchOps, ...s.windowOps].map((o) => o.into).filter(Boolean),
      ...(s.steps || []).map(createdColumn).filter((c): c is string => !!c),
    ];
    const columns = Array.from(new Set([...kept, ...created])).filter((c) => !dropped.has(c));
    ops.push({ op: 'select', columns });
  }
  // 20. pivot / unpivot
  if (s.pivotConfig && s.pivotConfig.index && s.pivotConfig.columns && s.pivotConfig.values) {
    ops.push({
      op: 'pivot', index: csv(String(s.pivotConfig.index)), pivot_column: String(s.pivotConfig.columns),
      value_columns: csv(String(s.pivotConfig.values)), agg_func: s.pivotConfig.aggfunc || 'sum',
    });
  }
  if (s.unpivotConfig && s.unpivotConfig.id_vars) {
    const ids = Array.isArray(s.unpivotConfig.id_vars) ? s.unpivotConfig.id_vars : csv(String(s.unpivotConfig.id_vars));
    const vals = Array.isArray(s.unpivotConfig.value_vars) ? s.unpivotConfig.value_vars : csv(String(s.unpivotConfig.value_vars || ''));
    const op: PipelineOp = { op: 'unpivot', id_columns: ids };
    if (vals.length) op.value_columns = vals;
    if (s.unpivotConfig.var_name) op.var_name = s.unpivotConfig.var_name;
    if (s.unpivotConfig.value_name) op.value_name = s.unpivotConfig.value_name;
    ops.push(op);
  }
  // column order (a header-only change in the preview) as a final select
  if (s.orderedOutputColumns && s.orderedOutputColumns.length > 0) ops.push({ op: 'select', columns: [...s.orderedOutputColumns] });
  // 21. sample
  if (s.sampleConfig && (s.sampleConfig.n || s.sampleConfig.fraction)) {
    const { n, fraction, random } = s.sampleConfig;
    // A plain first-N stays `limit` (works with every library version); random or fraction is the `sample` op.
    if (n && !random) ops.push({ op: 'limit', n });
    else ops.push(n ? { op: 'sample', n, ...(random ? {} : { random: false }) } : { op: 'sample', fraction, ...(random ? {} : { random: false }) });
  }
  // 22. limit
  if (s.limitRows !== null && s.limitRows > 0) ops.push({ op: 'limit', n: s.limitRows });

  return { operations: ops, unsupportedSteps };
}

// ---------- warehouse_pipeline (SQL in the warehouse) ----------

/** SQL text for one warehouse dialect: identifiers, literals, casts and the functions that differ between them. */
export function warehouseSql(d: WarehouseDialect) {
  const backtick = d === 'mysql' || d === 'bigquery' || d === 'databricks';
  const q = (c: string) => (d === 'mssql' ? `[${c.replace(/]/g, ']]')}]` : backtick ? `\`${c.replace(/`/g, '``')}\`` : `"${c.replace(/"/g, '""')}"`);
  const lit = (v: string) => `'${(backtick ? String(v).replace(/\\/g, '\\\\') : String(v)).replace(/'/g, "''")}'`;
  const textType = d === 'bigquery' || d === 'databricks' ? 'STRING' : d === 'mysql' ? 'CHAR' : d === 'mssql' ? 'NVARCHAR(MAX)' : 'VARCHAR';
  const str = (c: string) => `CAST(${q(c)} AS ${textType})`;
  const num = (c: string) => ({
    duckdb: `TRY_CAST(${q(c)} AS DOUBLE)`, databricks: `TRY_CAST(${q(c)} AS DOUBLE)`, mssql: `TRY_CAST(${q(c)} AS FLOAT)`,
    snowflake: `TRY_TO_DOUBLE(TO_VARCHAR(${q(c)}))`, bigquery: `SAFE_CAST(${q(c)} AS FLOAT64)`,
    postgres: `CAST(${q(c)} AS DOUBLE PRECISION)`, redshift: `CAST(${q(c)} AS DOUBLE PRECISION)`, mysql: `CAST(${q(c)} AS DECIMAL(38,10))`,
  } as Record<WarehouseDialect, string>)[d];
  const ts = (c: string) => `CAST(${q(c)} AS ${d === 'mysql' ? 'DATETIME' : d === 'mssql' ? 'DATETIME2' : 'TIMESTAMP'})`;
  const concat = (parts: string[]) => (d === 'mysql' || d === 'mssql' ? `CONCAT(${parts.join(', ')})` : parts.join(' || '));
  /** The editor's filter semantics: text compares ignore case, > and < compare numbers. */
  const predicate = (column: string, operator: string, value: string) => {
    const v = (value ?? '').trim();
    const lowered = `LOWER(${str(column)})`;
    switch (operator) {
      case 'equals': return `${lowered} = ${lit(v.toLowerCase())}`;
      case 'not_equals': return `COALESCE(${lowered}, '') <> ${lit(v.toLowerCase())}`;
      case 'contains': return `${lowered} LIKE ${lit(`%${v.toLowerCase()}%`)}`;
      case 'not_contains': return `COALESCE(${lowered}, '') NOT LIKE ${lit(`%${v.toLowerCase()}%`)}`;
      case 'greater_than': return isNum(v) ? `${num(column)} > ${Number(v)}` : `${q(column)} > ${lit(v)}`;
      case 'less_than': return isNum(v) ? `${num(column)} < ${Number(v)}` : `${q(column)} < ${lit(v)}`;
      default: return '1 = 0';
    }
  };
  const over = (partitionBy: string[], orderBy?: string, asc = true, frame = false) => {
    const parts: string[] = [];
    if (partitionBy.length) parts.push(`PARTITION BY ${partitionBy.map(q).join(', ')}`);
    if (orderBy) parts.push(`ORDER BY ${q(orderBy)} ${asc ? 'ASC' : 'DESC'}`);
    if (orderBy && frame) parts.push('ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW');
    return `OVER (${parts.join(' ')})`;
  };
  const split = (c: string, delim: string, i: number): string | null => {
    if (d === 'bigquery') return `SPLIT(${str(c)}, ${lit(delim)})[SAFE_OFFSET(${i})]`;
    if (d === 'mssql' || d === 'mysql') return null;
    return `SPLIT_PART(${str(c)}, ${lit(delim)}, ${i + 1})`;
  };
  const datePart = (c: string, part: string): string | null => {
    if (part === 'dayofweek') {
      if (d === 'postgres' || d === 'redshift' || d === 'duckdb') return `CAST(EXTRACT(DOW FROM ${ts(c)}) AS INTEGER)`;
      if (d === 'bigquery') return `EXTRACT(DAYOFWEEK FROM ${ts(c)}) - 1`;
      if (d === 'mysql' || d === 'databricks') return `DAYOFWEEK(${ts(c)}) - 1`;
      if (d === 'snowflake') return `MOD(DAYOFWEEKISO(${ts(c)}), 7)`;
      return null;
    }
    const p = ({ year: 'YEAR', month: 'MONTH', day: 'DAY', hour: 'HOUR' } as Record<string, string>)[part] ?? 'YEAR';
    return d === 'mssql' ? `DATEPART(${p.toLowerCase()}, ${ts(c)})` : `CAST(EXTRACT(${p} FROM ${ts(c)}) AS INTEGER)`;
  };
  const substring = (c: string, start: number, length: number | null) => {
    const fn = d === 'bigquery' ? 'SUBSTR' : 'SUBSTRING';
    if (length !== null && length !== undefined) return `${fn}(${str(c)}, ${start}, ${length})`;
    return d === 'mssql' ? `SUBSTRING(${str(c)}, ${start}, LEN(${str(c)}))` : `${fn}(${str(c)}, ${start})`;
  };
  const stringOp = (c: string, op: string): string | null => {
    const s = str(c);
    switch (op) {
      case 'upper': return `UPPER(${s})`;
      case 'lower': return `LOWER(${s})`;
      case 'trim': return `TRIM(${s})`;
      // first character upper, the rest lower ("SAM MOORE" -> "Sam moore")
      case 'sentence':
        if (d === 'mssql') return `UPPER(LEFT(${s}, 1)) + LOWER(SUBSTRING(${s}, 2, LEN(${s})))`;
        if (d === 'mysql') return `CONCAT(UPPER(SUBSTR(${s}, 1, 1)), LOWER(SUBSTR(${s}, 2)))`;
        return `UPPER(SUBSTR(${s}, 1, 1)) || LOWER(SUBSTR(${s}, 2))`;
      case 'title': return ['postgres', 'snowflake', 'redshift', 'bigquery', 'databricks'].includes(d) ? `INITCAP(${s})` : null;
      case 'remove_punctuation':
        if (d === 'postgres' || d === 'duckdb') return `REGEXP_REPLACE(${s}, '[[:punct:]]', '', 'g')`;
        if (['snowflake', 'bigquery', 'mysql', 'redshift'].includes(d)) return `REGEXP_REPLACE(${s}, '[[:punct:]]', '')`;
        return null;
      default: return null;
    }
  };
  return { q, lit, str, num, ts, concat, predicate, over, split, datePart, substring, stringOp };
}

const SQL_AGGS = new Set(['sum', 'count', 'mean', 'min', 'max', 'median', 'nunique']);

/** The editor's steps as warehouse_pipeline SQL ops for `dialect`, in the order the preview applies them. Columns are
 *  tracked through the steps so a step that changes a column in place (warehouse_pipeline has no rename and its
 *  with_columns only adds) becomes one `sql` projection over every column. */
export function recipeToWarehouseOps(s: RecipeState, dialect: WarehouseDialect): RecipeConversion {
  const d = dialect;
  const W = warehouseSql(d);
  const ops: PipelineOp[] = [];
  const unsupportedSteps: string[] = [];
  const skip = (label: string) => { if (!unsupportedSteps.includes(label)) unsupportedSteps.push(label); };
  let cols: string[] | null = s.allColumns.length ? [...s.allColumns] : null;

  /** SELECT every current column, replacing / renaming some. */
  const project = (exprs: Record<string, string>, renames: Record<string, string> = {}) => {
    const sel = (cols as string[]).map((c) => {
      const out = renames[c] ?? c;
      return exprs[c] !== undefined ? `${exprs[c]} AS ${W.q(out)}` : out !== c ? `${W.q(c)} AS ${W.q(out)}` : W.q(c);
    });
    ops.push({ op: 'sql', sql: `SELECT ${sel.join(', ')} FROM <<self>>` });
    cols = (cols as string[]).map((c) => renames[c] ?? c);
  };
  /** Set columns to SQL expressions: new ones are added (with_columns), existing ones replaced in place. */
  const setColumns = (label: string, exprs: Record<string, string>, inPlace = false) => {
    const names = Object.keys(exprs);
    if (names.length === 0) return;
    const existing = cols ? names.filter((n) => cols!.includes(n)) : [];
    if (existing.length > 0 || (inPlace && cols === null)) {
      if (cols === null) { skip(label); return; }
      const added = names.filter((n) => !cols!.includes(n));
      project(Object.fromEntries(existing.map((n) => [n, exprs[n]])));
      if (added.length) { ops.push({ op: 'with_columns', expressions: Object.fromEntries(added.map((n) => [n, exprs[n]])) }); cols.push(...added); }
      return;
    }
    ops.push({ op: 'with_columns', expressions: exprs });
    if (cols) cols.push(...names);
  };

  // 1. filters
  s.filters.forEach((f) => {
    if (!f.column || !(f.value ?? '').trim()) return;
    ops.push({ op: 'filter', predicate: W.predicate(f.column, f.operator, f.value) });
  });
  // 2-4. rows
  if (s.dropDuplicates) ops.push({ op: 'distinct' });
  if (s.dropNA) {
    if (cols) ops.push({ op: 'filter', predicate: cols.map((c) => `${W.q(c)} IS NOT NULL`).join(' AND ') });
    else skip('Drop rows with blanks');
  }
  if (s.fillNAValue) skip('Fill blanks');
  // 5. group by / aggregate
  const aggEntries = Object.entries(s.aggregations);
  if (aggEntries.some(([, agg]) => !SQL_AGGS.has(agg))) {
    skip('First / last value of a group');
  } else if (s.groupByColumns.length > 0 && aggEntries.length > 0) {
    ops.push({
      op: 'group_by', group_by: [...s.groupByColumns],
      aggregations: Object.fromEntries(aggEntries.map(([col, agg]) => [col, { col, agg }])),
    });
    cols = [...s.groupByColumns, ...aggEntries.map(([c]) => c).filter((c) => !s.groupByColumns.includes(c))];
  } else if (s.groupByColumns.length > 0) {
    ops.push({ op: 'select', columns: [...s.groupByColumns] }, { op: 'distinct' });
    cols = [...s.groupByColumns];
  } else if (aggEntries.length > 0) {
    const fn: Record<string, (c: string) => string> = {
      sum: (c) => `SUM(${W.q(c)})`, count: () => 'COUNT(*)', mean: (c) => `AVG(${W.q(c)})`, min: (c) => `MIN(${W.q(c)})`,
      max: (c) => `MAX(${W.q(c)})`, median: (c) => `MEDIAN(${W.q(c)})`, nunique: (c) => `COUNT(DISTINCT ${W.q(c)})`,
    };
    ops.push({ op: 'sql', sql: `SELECT ${aggEntries.map(([c, agg]) => `${fn[agg](c)} AS ${W.q(c)}`).join(', ')} FROM <<self>>` });
    cols = aggEntries.map(([c]) => c);
  }
  // 6. sort
  if (s.sortColumns.length > 0) {
    ops.push(s.sortAscending ? { op: 'sort', by: [...s.sortColumns] } : { op: 'sort', by: [...s.sortColumns], descending: true });
  }
  // 7. rename (a projection: warehouse_pipeline has no rename op)
  const renames = Object.fromEntries(Object.entries(s.columnRenames).filter(([a, b]) => a && b && a !== b));
  if (Object.keys(renames).length > 0) {
    if (cols) project({}, renames);
    else skip('Rename columns');
  }
  const rename = (c: string) => s.columnRenames[c] || c;
  // 7b. the ordered steps, as portable SQL where there is one
  (s.steps || []).forEach((step) => {
    if (!isComplete(step)) return;
    const label = describeStep(step).label;
    switch (step.kind) {
      case 'cast': {
        const c = step.column;
        const bigint = d === 'bigquery' ? 'INT64' : d === 'mysql' ? 'SIGNED' : 'BIGINT';
        const words = (ws: string[]) => ws.map((w) => W.lit(w)).join(', ');
        const expr = step.to === 'text' ? W.str(c)
          : step.to === 'decimal' ? W.num(c)
          : step.to === 'integer' ? `CAST(ROUND(${W.num(c)}) AS ${bigint})`
          : d === 'mssql' ? null
          : `CASE WHEN LOWER(TRIM(${W.str(c)})) IN (${words(['true', 't', 'yes', 'y', '1'])}) THEN TRUE WHEN LOWER(TRIM(${W.str(c)})) IN (${words(['false', 'f', 'no', 'n', '0'])}) THEN FALSE END`;
        if (expr === null) skip(label); else setColumns(label, { [c]: expr }, true);
        return;
      }
      case 'coalesce':
        setColumns(label, { [step.into]: `COALESCE(${step.columns.map((c) => W.q(c)).join(', ')})` });
        return;
      case 'topN':
        // warehouse_pipeline's top_n_per_group needs a column to rank by.
        if (!step.orderBy) { skip(`${label} (pick a column to rank by)`); return; }
        ops.push({ op: 'top_n_per_group', group_by: [...step.groupBy], sort_by: step.orderBy, n: step.n, ...(step.descending ? {} : { ascending: true }) });
        return;
      default:
        // Parse dates and split into rows have no SQL that every warehouse accepts.
        skip(label);
    }
  });
  // 8. replace (text, in place)
  s.replaceOps.forEach((r) => {
    if (!r.column || !r.find) return;
    if (r.find.startsWith('/') && r.find.lastIndexOf('/') > 0) { skip('Replace with a pattern'); return; }
    setColumns('Replace text', { [r.column]: `REPLACE(${W.str(r.column)}, ${W.lit(r.find)}, ${W.lit(r.replace)})` }, true);
  });
  // 9. split
  s.splitOps.forEach((sp) => {
    const targets = csv(sp.into);
    if (!sp.column || !sp.delimiter || targets.length === 0) return;
    const exprs = targets.map((_, i) => W.split(sp.column, sp.delimiter, i));
    if (exprs.some((e) => e === null)) { skip('Split a column'); return; }
    setColumns('Split a column', Object.fromEntries(targets.map((t, i) => [t, exprs[i] as string])));
  });
  // 10. case-when
  s.caseWhenOps.forEach((cw) => {
    const branches = cw.branches.filter((b) => b.column);
    if (!cw.into || branches.length === 0) return;
    const expr = `CASE ${branches.map((b) => `WHEN ${W.predicate(b.column, b.operator, b.value)} THEN ${W.lit(b.then)}`).join(' ')} ELSE ${W.lit(cw.else ?? '')} END`;
    setColumns('If / then column', { [cw.into]: expr });
  });
  // 11. concat
  s.concatOps.forEach((c) => {
    const cs = csv(c.columns);
    if (!c.into || cs.length === 0) return;
    const parts: string[] = [];
    cs.forEach((x, i) => { if (i > 0 && c.separator) parts.push(W.lit(c.separator)); parts.push(`COALESCE(${W.str(x)}, '')`); });
    setColumns('Combine columns', { [c.into]: W.concat(parts) });
  });
  // 12. date parts (day of week: Sunday = 0, like the preview)
  s.dateExtractOps.forEach((dt) => {
    if (!dt.column || !dt.into) return;
    const expr = W.datePart(dt.column, dt.part);
    if (expr === null) { skip('Day of week'); return; }
    setColumns('Date part', { [dt.into]: expr });
  });
  // 13. substring (start is 1-based in the editor, as in SQL)
  s.substringOps.forEach((sub) => {
    if (!sub.column || !sub.into) return;
    setColumns('Part of text', { [sub.into]: W.substring(sub.column, Math.max(1, sub.start || 1), sub.length) });
  });
  // 14. numeric
  s.numericOps.forEach((n) => {
    if (!n.column || !n.into) return;
    const x = W.num(n.column);
    const expr = ({ floor: `FLOOR(${x})`, ceil: d === 'mssql' ? `CEILING(${x})` : `CEIL(${x})`, abs: `ABS(${x})` } as Record<string, string>)[n.op]
      ?? `ROUND(${x}, ${Math.max(0, n.digits ?? 0)})`;
    setColumns('Round numbers', { [n.into]: expr });
  });
  // 15a. bin
  s.binOps.forEach((b) => {
    const bounds = csv(b.boundaries).map(Number).filter((n) => !isNaN(n));
    if (!b.column || !b.into || bounds.length === 0) return;
    const labels = csv(b.labels);
    const x = W.num(b.column);
    const expr = `CASE WHEN ${x} IS NULL THEN NULL ${bounds.map((bd, i) => `WHEN ${x} <= ${bd} THEN ${W.lit(binLabel(bounds, labels, i))}`).join(' ')} ELSE ${W.lit(binLabel(bounds, labels, bounds.length))} END`;
    setColumns('Group numbers into ranges', { [b.into]: expr });
  });
  // 15b. dedupe on some columns: one row per key (which one isn't defined in SQL without an order)
  if (s.dedupeSubset && csv(s.dedupeSubset.subsetCols).length > 0) {
    const subset = csv(s.dedupeSubset.subsetCols);
    if (cols) {
      const rn = '_dedup_rn';
      ops.push({ op: 'sql', sql: `SELECT ${cols.map(W.q).join(', ')} FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY ${subset.map(W.q).join(', ')} ORDER BY ${subset.map(W.q).join(', ')}) AS ${W.q(rn)} FROM <<self>>) AS _t WHERE ${W.q(rn)} = 1` });
    } else {
      skip('Remove duplicates by column');
    }
  }
  // 15c. running total
  s.cumsumOps.forEach((c) => {
    if (!c.column || !c.into || !c.orderBy) return;
    setColumns('Running total', { [c.into]: `SUM(COALESCE(${W.num(c.column)}, 0)) ${W.over(csv(c.partitionBy), c.orderBy, c.orderAsc, true)}` });
  });
  // 15d. fill down / up: IGNORE NULLS isn't portable across warehouses
  s.fillDirectionOps.forEach((f) => { if (f.column && f.orderBy) skip('Fill down / up'); });
  // 15. count matching
  s.countMatchOps.forEach((c) => {
    if (!c.column || !c.into || !(c.value ?? '').trim()) return;
    setColumns('Count matching rows', { [c.into]: `SUM(CASE WHEN ${W.predicate(c.column, c.operator, c.value)} THEN 1 ELSE 0 END) ${W.over(csv(c.partitionBy))}` });
  });
  // 16. rank / row number (the library's rank op: real SQL window functions)
  s.windowOps.forEach((w) => {
    if (!w.orderBy || !w.into) return;
    const method = w.kind === 'row_number' ? 'row_number' : w.kind === 'dense_rank' ? 'dense_rank' : 'rank';
    if (cols && cols.includes(w.into)) {
      const fn = method === 'row_number' ? 'ROW_NUMBER()' : method === 'dense_rank' ? 'DENSE_RANK()' : 'RANK()';
      setColumns('Rank rows', { [w.into]: `${fn} ${W.over(csv(w.partitionBy), w.orderBy, w.orderAsc)}` });
      return;
    }
    const op: PipelineOp = { op: 'rank', order_by: [w.orderBy], method, ascending: w.orderAsc, output_column: w.into };
    const parts = csv(w.partitionBy);
    if (parts.length) op.group_by = parts;
    ops.push(op);
    if (cols) cols.push(w.into);
  });
  // 17. text cleanup (in place)
  s.stringOperations.forEach((so) => {
    const expr = W.stringOp(so.column, so.operation);
    if (expr === null) { skip(so.operation === 'title' ? 'Title Case' : 'Remove punctuation'); return; }
    setColumns('Clean up text', { [so.column]: expr }, true);
  });
  // 18. calculated columns (the user's own SQL)
  Object.entries(s.calculatedColumns).forEach(([name, expr]) => {
    if (name && expr) setColumns('Calculated column', { [name]: expr });
  });
  // 19. drop columns (picked by their original names, dropped after renames)
  if (s.columnsToDrop.length > 0) {
    const dropped = Array.from(new Set(s.columnsToDrop.map(rename)));
    if (cols) {
      const kept = cols.filter((c) => !dropped.includes(c));
      ops.push({ op: 'select', columns: kept });
      cols = kept;
    } else if (['duckdb', 'snowflake', 'bigquery', 'databricks'].includes(d)) {
      ops.push({ op: 'drop', columns: dropped });
    } else {
      skip('Remove columns');
    }
  }
  // 19b. keep only the ticked columns (+ columns the steps created)
  const grouped = s.groupByColumns.length > 0 || aggEntries.length > 0;
  if (!grouped && s.selectedColumns.length > 0 && s.selectedColumns.length < s.allColumns.length) {
    const dropped = new Set(s.columnsToDrop.map(rename));
    const kept = s.allColumns.filter((c) => s.selectedColumns.includes(c)).map(rename);
    const created = cols ? cols.filter((c) => !s.allColumns.map(rename).includes(c)) : [];
    const columns = Array.from(new Set([...kept, ...created])).filter((c) => !dropped.has(c));
    ops.push({ op: 'select', columns });
    cols = columns;
  }
  // 20. pivot needs its values up front in SQL; unpivot is a UNION ALL per column
  if (s.pivotConfig && s.pivotConfig.index && s.pivotConfig.columns && s.pivotConfig.values) skip('Pivot');
  if (s.unpivotConfig && s.unpivotConfig.id_vars) {
    const ids: string[] = Array.isArray(s.unpivotConfig.id_vars) ? s.unpivotConfig.id_vars : csv(String(s.unpivotConfig.id_vars));
    let vals: string[] = Array.isArray(s.unpivotConfig.value_vars) ? s.unpivotConfig.value_vars : csv(String(s.unpivotConfig.value_vars || ''));
    if (!vals.length && cols) vals = cols.filter((c) => !ids.includes(c));
    if (!vals.length) {
      skip('Unpivot');
    } else {
      const op: PipelineOp = { op: 'unpivot', id_columns: ids, value_columns: vals };
      if (s.unpivotConfig.var_name) op.var_column = s.unpivotConfig.var_name;
      if (s.unpivotConfig.value_name) op.value_column = s.unpivotConfig.value_name;
      ops.push(op);
      cols = [...ids, String(op.var_column ?? 'variable'), String(op.value_column ?? 'value')];
    }
  }
  // column order as a final select
  if (s.orderedOutputColumns && s.orderedOutputColumns.length > 0) ops.push({ op: 'select', columns: [...s.orderedOutputColumns] });
  // 21. sample
  if (s.sampleConfig && (s.sampleConfig.n || s.sampleConfig.fraction)) {
    // A plain first-N stays `limit`; random or fraction is warehouse_pipeline's `sample` op. MySQL and Redshift can't
    // LIMIT by a computed count, so they take `n` only.
    const { n, fraction, random } = s.sampleConfig;
    if (n && !random) ops.push({ op: 'limit', n });
    else if (n) ops.push({ op: 'sample', n });
    else if (dialect === 'mysql' || dialect === 'redshift') skip('Sample a fraction of rows');
    else ops.push({ op: 'sample', fraction, ...(random ? {} : { random: false }) });
  }
  // 22. limit
  if (s.limitRows !== null && s.limitRows > 0) ops.push({ op: 'limit', n: s.limitRows });

  return { operations: ops, unsupportedSteps };
}

// ---------- existing ops: labels and editability ----------

export const TEXT_CASE_LABELS: Record<string, string> = {
  upper: 'UPPERCASE', lower: 'lowercase', title: 'Title Case', sentence: 'Sentence case',
};

const COMMON_OPS = ['filter', 'with_columns', 'select', 'drop', 'rename', 'group_by', 'sort', 'head', 'tail', 'head_per_group',
  'limit', 'sample', 'text_case', 'unique', 'drop_nulls', 'fill_null', 'cast', 'sql', 'pivot', 'unpivot', 'rank', 'window_calculation'];
/** Ops the editor can show a form for. Others (joins/unions/lookups across steps, route lanes, ops newer than this list)
 *  are shown read-only and saved back untouched. */
export const EDITABLE_OPS: Record<PipelineEngine, Set<string>> = {
  pandas: new Set(COMMON_OPS),
  polars: new Set([...COMMON_OPS, 'explode', 'to_datetime', 'coalesce']),
  // warehouse_pipeline's single-table ops (joins / unions / lookups read another table: shown locked, kept as written).
  warehouse: new Set(['filter', 'with_columns', 'select', 'drop', 'group_by', 'sort', 'limit', 'sample', 'top_n', 'top_n_per_group',
    'dedup', 'distinct', 'sql', 'pivot', 'unpivot', 'rank', 'window_calculation']),
};

export function isEditableOp(op: PipelineOp, engine: PipelineEngine): boolean {
  return !!op && typeof op.op === 'string' && EDITABLE_OPS[engine].has(op.op.toLowerCase());
}

const list = (v: any) => (Array.isArray(v) ? v.join(', ') : v === undefined || v === null ? '' : String(v));

export type OpIcon = 'filter' | 'sort' | 'rank' | 'sigma' | 'rotate' | 'wand' | 'group' | 'calc' | 'cols' | 'package' | 'packageOpen' | 'play' | 'arrows';

/** The words for a text step Designer itself wrote as a one-column expression (see stringOpExpr): "Title Case
 *  region" instead of `pl.col("region").cast(pl.String).str.to_titlecase()`. Null for anything else, which keeps the
 *  code as the detail. */
export function friendlyStringStep(column: string, code: string): string | null {
  const c = code.replace(/\s+/g, '');
  const q = column.replace(/\s+/g, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The expression must read this same column, so a derived column ("a" from "b") keeps its code.
  if (!new RegExp(`(pl\\.col|df\\[)\\(?["']${q}["']`).test(c)) return null;
  if (/concat_str\(\[.*slice\(0,1\)\.str\.to_uppercase\(\).*slice\(1\)\.str\.to_lowercase\(\)/.test(c) || /\.str\[:1\]\.str\.upper\(\)\+.*\.str\[1:\]\.str\.lower\(\)$/.test(c)) return `Sentence case ${column}`;
  if (/\.str\.(to_titlecase|title)\(\)$/.test(c)) return `Title Case ${column}`;
  if (/\.str\.(to_uppercase|upper)\(\)$/.test(c)) return `UPPER CASE ${column}`;
  if (/\.str\.(to_lowercase|lower)\(\)$/.test(c)) return `lower case ${column}`;
  if (/\.str\.(strip_chars|strip)\(\)$/.test(c)) return `Trim spaces in ${column}`;
  if (/\.str\.replace(_all)?\(.*\[\^\\w\\s\]/.test(c)) return `Remove punctuation from ${column}`;
  return null;
}

/** An imported op names the tool it came from first: "12 Formula: flag the late ones". */
const FROM_TOOL = /^(\d+ [^:]{1,40})(?::\s*(.+))?$/;

/** A one-line label + detail for an existing op, for the recipe panel: in the words it was given (`label:`), if any. */
export function describeOp(op: PipelineOp): { label: string; detail?: string; icon: OpIcon; /** The other app's tool it came from. */ from?: string } {
  const said = describeWhatItDoes(op);
  const own = typeof op.label === 'string' ? op.label.trim() : '';
  const tool = own.match(FROM_TOOL);
  if (tool) {
    const words = tool[2]?.trim() ?? '';
    // A word or two ("stores") only makes sense next to the tool's name: then what it does says more. SQL says nothing by itself.
    const good = words.split(/\s+/).length > 2 || (said.label === 'SQL' && words);
    return { ...said, label: good ? words[0].toUpperCase() + words.slice(1) : said.label, detail: said.detail ?? (good ? said.label : undefined), from: tool[1] };
  }
  return own ? { ...said, label: own, detail: said.detail ?? said.label } : said;
}

function describeWhatItDoes(op: PipelineOp): { label: string; detail?: string; icon: OpIcon } {
  const kind = String(op?.op ?? '?').toLowerCase();
  switch (kind) {
    case 'filter': if (/^"(?:[^"]|"")+" IS NOT NULL(?: OR "(?:[^"]|"")+" IS NOT NULL)*$/.test(String(op.predicate))) return { label: String(op.predicate).includes(' OR ') ? 'Drop empty rows' : `Drop rows without ${String(op.predicate).slice(1, -13)}`, icon: 'filter' };
      return { label: 'Keep rows where', detail: op.predicate, icon: 'filter' };
    case 'with_columns': {
      const all = { ...(op.expressions || {}), ...(op.python_expressions || {}) };
      const names = Object.keys(all);
      const friendly = names.length === 1 ? friendlyStringStep(names[0], String(all[names[0]])) : null;
      if (friendly) return { label: friendly, icon: 'wand' };
      return { label: names.length ? `Set ${names.join(', ')}` : 'Add columns', detail: names.length === 1 ? String(all[names[0]]) : undefined, icon: 'calc' };
    }
    case 'select': return { label: 'Keep columns', detail: list(op.columns), icon: 'cols' };
    case 'drop': return { label: 'Drop columns', detail: list(op.columns), icon: 'cols' };
    case 'rename': return { label: 'Rename columns', detail: op.mapping ? Object.entries(op.mapping).map(([k, v]) => `${k}→${v}`).join(', ') : op.name_expression, icon: 'cols' };
    case 'group_by': return { label: list(op.group_by) ? `Totals for each ${list(op.group_by)}` : 'Totals', detail: list(Object.keys(op.aggregations || {})) || undefined, icon: 'group' };
    case 'sort': return { label: `Sort by ${list(op.by)}`, detail: Array.isArray(op.descending) ? undefined : op.descending ? 'Z to A, high to low' : 'A to Z, low to high', icon: 'sort' };
    case 'head': case 'limit': return { label: 'Limit', detail: `${op.n} rows`, icon: 'play' };
    case 'sample': return {
      label: op.random === false ? 'Keep first rows' : 'Random sample',
      detail: op.n != null ? `${op.n} rows` : `${Math.round(Number(op.fraction) * 100)}% of rows`, icon: 'play',
    };
    case 'tail': return { label: 'Last rows', detail: `${op.n} rows`, icon: 'play' };
    case 'text_case': return { label: TEXT_CASE_LABELS[String(op.case)] ?? 'Change text case', detail: list(op.columns), icon: 'wand' };
    case 'unique': return { label: 'Drop duplicates', detail: op.subset ? `by ${list(op.subset)}${op.keep ? ` (keep ${op.keep})` : ''}` : undefined, icon: 'wand' };
    case 'drop_nulls': return { label: 'Drop rows with blanks', detail: op.subset ? `in ${list(op.subset)}` : undefined, icon: 'wand' };
    case 'fill_null': return { label: 'Fill blanks', detail: `with ${JSON.stringify(op.value ?? 0)}`, icon: 'wand' };
    case 'cast': return { label: 'Change types', detail: op.mapping ? Object.entries(op.mapping).map(([k, v]) => `${k}: ${v}`).join(', ') : undefined, icon: 'cols' };
    case 'surrogate_key': return { label: 'Number the rows', detail: op.column ? `in ${op.column}` : undefined, icon: 'rank' };
    case 'sql': return { label: 'SQL', detail: op.sql, icon: 'package' };
    case 'pivot': return { label: 'Pivot', detail: `${list(op.pivot_column)} → columns`, icon: 'arrows' };
    case 'unpivot': return { label: 'Unpivot', detail: list(op.value_columns), icon: 'arrows' };
    case 'rank': return { label: 'Rank', detail: list(op.order_by), icon: 'rank' };
    case 'explode': return { label: 'Split into rows', detail: list(op.columns ?? op.column), icon: 'arrows' };
    case 'to_datetime': return { label: 'Parse dates', detail: `${op.column}${op.pattern ? ` (${op.pattern})` : ''}`, icon: 'calc' };
    case 'coalesce': return { label: `First non-blank → ${op.output_column}`, detail: list(op.columns), icon: 'calc' };
    case 'head_per_group': return { label: `Top ${op.n} per group`, detail: list(op.group_by), icon: 'play' };
    case 'join': {
      const other = op.right?.ref ? `“${stepTitle(op.right.ref)}”` : typeof op.right === 'string' ? op.right : '';
      if (op.how === 'cross') return { label: `Pair with every row of ${other || 'the other table'}`, icon: 'arrows' };
      return { label: other ? `Join with ${other}` : 'Join', detail: list(op.on_columns ?? op.on) ? `by ${list(op.on_columns ?? op.on)}` : undefined, icon: 'arrows' };
    }
    case 'distinct': return { label: 'Drop duplicates', icon: 'wand' };
    case 'dedup': return { label: 'Drop duplicates', detail: op.subset ? `by ${list(op.subset)}` : undefined, icon: 'wand' };
    case 'top_n': return { label: `Top ${op.n}`, detail: `by ${list(op.sort_by)}`, icon: 'rank' };
    case 'top_n_per_group': return { label: `Top ${op.n} per group`, detail: `${list(op.group_by)} · by ${list(op.sort_by)}`, icon: 'rank' };
    case 'window_calculation': return { label: String(op.function || 'Window').toUpperCase(), detail: list(op.order_by), icon: 'rank' };
    case 'union': return { label: 'Append rows', detail: typeof op.other === 'string' ? `from ${op.other}` : op.other?.ref ? `from step ${op.other.ref}` : undefined, icon: 'arrows' };
    case 'lookup': return { label: 'Look up', detail: typeof op.right === 'string' ? `in ${op.right}` : op.right?.ref ? `in step ${op.right.ref}` : undefined, icon: 'arrows' };
    default: return { label: kind, icon: 'package' };
  }
}
