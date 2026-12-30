/**
 * Recipe steps kept as one ordered list (newer steps; the editor's older steps live in their own typed lists).
 *
 * Each step has three faces that must agree:
 *  - `applyStep`: the browser preview, on the rows the editor holds;
 *  - `stepToOps`: the pipeline ops a save writes, for polars_pipeline (new assets) or the pandas_pipeline /
 *    polars_pipeline being edited, from Eric's component library;
 *  - `describeStep`: the recipe panel's one-line label.
 *
 * Derived values are written as `with_columns` python_expressions (lenient: a value that can't be converted becomes
 * blank, like the preview), so they run on every library version. Only "Split into rows" and "Top N per group" need
 * the library's own ops (`explode`, `head_per_group`).
 */
import type { PipelineEngine, PipelineOp } from './recipeOps';

export type CastTarget = 'text' | 'integer' | 'decimal' | 'boolean';
export type DateFormat = 'auto' | '%Y-%m-%d' | '%m/%d/%Y' | '%d/%m/%Y' | '%Y-%m-%d %H:%M:%S';

export type RecipeStep =
  | { kind: 'cast'; column: string; to: CastTarget }
  | { kind: 'parseDate'; column: string; format: DateFormat; into: string }
  | { kind: 'coalesce'; columns: string[]; into: string }
  | { kind: 'explode'; column: string; delimiter: string }
  | { kind: 'topN'; groupBy: string[]; n: number; orderBy: string; descending: boolean };

export type StepKind = RecipeStep['kind'];

export const STEP_KINDS: Array<{ kind: StepKind; title: string; hint: string }> = [
  { kind: 'cast', title: 'Change Type', hint: 'Treat a column as text, whole numbers, decimals or true/false. Values that don\'t fit become blank.' },
  { kind: 'parseDate', title: 'Parse Dates', hint: 'Turn text such as "03/14/2025" into a real date, so it sorts and filters as a date.' },
  { kind: 'coalesce', title: 'First Non-Blank', hint: 'Take the first value that isn\'t blank from several columns, e.g. mobile, then work phone.' },
  { kind: 'explode', title: 'Split Into Rows', hint: 'One row per item for cells holding a list, e.g. "red, green" becomes two rows.' },
  { kind: 'topN', title: 'Top N per Group', hint: 'Keep the first N rows of each group, e.g. the 3 largest orders per customer.' },
];

export const CAST_LABELS: Record<CastTarget, string> = { text: 'Text', integer: 'Whole number', decimal: 'Decimal', boolean: 'True / false' };
export const DATE_FORMAT_LABELS: Record<DateFormat, string> = {
  auto: 'Detect automatically',
  '%Y-%m-%d': '2025-03-14 (year-month-day)',
  '%m/%d/%Y': '03/14/2025 (month/day/year)',
  '%d/%m/%Y': '14/03/2025 (day/month/year)',
  '%Y-%m-%d %H:%M:%S': '2025-03-14 09:30:00 (with time)',
};

const DATE_FORMATS: DateFormat[] = ['%Y-%m-%d', '%m/%d/%Y', '%d/%m/%Y', '%Y-%m-%d %H:%M:%S', 'auto'];

/** Share of a column's non-blank sample values `test` accepts (0 when there are none). */
function share(rows: Row[], column: string, test: (v: any) => boolean): number {
  const vals = rows.map((r) => r[column]).filter((v) => !blank(v) && String(v).trim() !== '');
  return vals.length ? vals.filter(test).length / vals.length : 0;
}

/** The column scoring highest (above `min`), or null. */
function best(columns: string[], score: (c: string) => number, min = 0.5): string | null {
  let pick: string | null = null, top = min;
  for (const c of columns) { const v = score(c); if (v > top) { top = v; pick = c; } }
  return pick;
}

// How people write amounts: "$1,200.50". The same rules run on the preview here and in the saved pipeline (`castExpr`): a
// currency sign in front goes, then each comma that has exactly three digits after it. "1.200,50" fits neither, so it stays text.
const CURRENCY = '^([-+]?)[$€£¥] *';
const GROUP_COMMA = '^([-+]?[0-9]+),([0-9]{3})\\b';
const GROUPS = 4; // up to trillions
export const plainNumber = (v: any): string => {
  let t = String(v).trim().replace(new RegExp(CURRENCY), '$1');
  for (let i = 0; i < GROUPS; i++) t = t.replace(new RegExp(GROUP_COMMA), '$1$2');
  return t;
};
export const looksNumericText = (v: any) => typeof v === 'string' && v.trim() !== '' && isFinite(Number(plainNumber(v)));

/**
 * A new step of `kind`, with defaults read off the data: Parse Dates picks the column (and format) that parses best,
 * Change Type a text column holding numbers, Split Into Rows a column whose cells hold lists, First Non-Blank columns
 * with blanks, Top N per Group a column with repeated values and a numeric one to rank by.
 */
export function newStep(kind: StepKind, columns: string[], rows: Row[] = []): RecipeStep {
  const first = columns[0] || '';
  const sample = rows.slice(0, 500);
  switch (kind) {
    case 'cast': {
      const numeric = best(columns, (c) => share(sample, c, looksNumericText), 0.8);
      const bool = best(columns, (c) => share(sample, c, (v) => castValue(v, 'boolean') !== null && typeof v === 'string'), 0.9);
      if (numeric) {
        const ints = share(sample, numeric, (v) => Number.isInteger(Number(String(v).trim())));
        return { kind, column: numeric, to: ints === 1 ? 'integer' : 'decimal' };
      }
      return bool ? { kind, column: bool, to: 'boolean' } : { kind, column: first, to: 'text' };
    }
    case 'parseDate': {
      let pick = { column: first, format: 'auto' as DateFormat, score: 0 };
      for (const c of columns) {
        if (sample.some((r) => typeof r[c] === 'number')) continue;
        for (const f of DATE_FORMATS) {
          const sc = share(sample, c, (v) => parseDateValue(v, f) !== null);
          if (sc > pick.score) pick = { column: c, format: f, score: sc };
        }
      }
      // Nothing looks like dates: leave the column unpicked rather than blank out the first one.
      const column = pick.score >= 0.5 ? pick.column : '';
      return { kind, column, format: pick.score >= 0.5 ? pick.format : 'auto', into: column };
    }
    case 'coalesce': {
      // The pair that best fills each other's blanks (rows where one is blank and the other isn't).
      const isBlank = (v: any) => blank(v) || String(v).trim() === '';
      const withBlanks = columns.filter((c) => sample.some((r) => isBlank(r[c])));
      let cols = columns.slice(0, 2), top = 0;
      withBlanks.forEach((a, i) => withBlanks.slice(i + 1).forEach((b) => {
        const fills = sample.filter((r) => isBlank(r[a]) !== isBlank(r[b])).length;
        if (fills > top) { top = fills; cols = [a, b]; }
      }));
      return { kind, columns: cols, into: cols.length ? `${cols[0]}_or_${cols[1] ?? 'other'}` : 'first_value' };
    }
    case 'explode': {
      for (const d of [',', ';', '|']) {
        const c = best(columns, (col) => share(sample, col, (v) => typeof v === 'string' && v.includes(d)), 0.2);
        if (c) return { kind, column: c, delimiter: d };
      }
      return { kind, column: '', delimiter: ',' };
    }
    case 'topN': {
      const n = sample.length || 1;
      const repeated = best(columns, (c) => {
        const distinct = new Set(sample.map((r) => r[c] ?? null)).size;
        return distinct > 1 && distinct <= n / 2 ? 1 - distinct / n : 0;
      }, 0);
      const ranked = best(columns.filter((c) => c !== repeated), (c) => share(sample, c, (v) => isFinite(Number(v)) && String(v).trim() !== ''), 0.8);
      return { kind, groupBy: repeated ? [repeated] : first ? [first] : [], n: 3, orderBy: ranked ?? '', descending: true };
    }
  }
}

/** What a column's values look like: drives the column menu's suggested steps and the "Suggested next" list. */
export interface ColumnTraits {
  /** Numbers written as text ("42", " 3.5"). */
  numericText: boolean;
  /** Real numbers. */
  numbers: boolean;
  /** Text that reads as dates, and the format that fits best. */
  dateText: DateFormat | null;
  /** A separator most list-like cells share (",", ";" or "|"), with the share of values holding it. */
  listDelimiter: { delimiter: string; share: number } | null;
  /** Blank values in the sample. */
  blanks: number;
  total: number;
}

export function columnTraits(column: string, rows: Row[]): ColumnTraits {
  const sample = rows.slice(0, 500);
  const strings = sample.some((r) => typeof r[column] === 'string');
  let dateText: DateFormat | null = null;
  if (strings && !sample.some((r) => typeof r[column] === 'number')) {
    let top = 0;
    for (const f of DATE_FORMATS) {
      const sc = share(sample, column, (v) => parseDateValue(v, f) !== null);
      if (sc > top + 1e-9) { top = sc; dateText = f; }
    }
    if (top < 0.8) dateText = null;
  }
  let listDelimiter: ColumnTraits['listDelimiter'] = null;
  for (const d of [',', ';', '|']) {
    const sh = share(sample, column, (v) => typeof v === 'string' && v.includes(d));
    if (sh >= 0.2 && (!listDelimiter || sh > listDelimiter.share)) listDelimiter = { delimiter: d, share: sh };
  }
  // Digits that are really codes (phone numbers, ZIPs, IDs, anything with a leading zero) stay text.
  const codeLike = /phone|mobile|fax|zip|postal|code|sku|account|(^|_)id$|_id_|^id_/i.test(column)
    || sample.some((r) => typeof r[column] === 'string' && /^0\d/.test(r[column].trim()));
  return {
    numericText: !codeLike && share(sample, column, looksNumericText) >= 0.8,
    numbers: share(sample, column, (v) => typeof v === 'number') >= 0.8,
    dateText,
    listDelimiter,
    blanks: sample.filter((r) => blank(r[column]) || String(r[column]).trim() === '').length,
    total: sample.length,
  };
}

/** A new step of `kind` aimed at `column` (picked from that column's menu); its other fields are read from the data. */
export function stepForColumn(kind: StepKind, column: string, columns: string[], rows: Row[] = []): RecipeStep {
  const sample = rows.slice(0, 500);
  const t = columnTraits(column, rows);
  switch (kind) {
    case 'cast':
      if (t.numericText) return { kind, column, to: share(sample, column, (v) => Number.isInteger(Number(plainNumber(v)))) === 1 ? 'integer' : 'decimal' };
      if (share(sample, column, (v) => typeof v === 'string' && castValue(v, 'boolean') !== null) >= 0.9) return { kind, column, to: 'boolean' };
      return { kind, column, to: t.numbers ? 'text' : 'decimal' };
    case 'parseDate':
      return { kind, column, format: t.dateText ?? 'auto', into: column };
    case 'coalesce': {
      // The column that fills most of this one's blanks, preferring one that is itself blank where this one isn't
      // (phone / mobile) over one that is simply always filled (a name).
      const isBlank = (v: any) => blank(v) || String(v).trim() === '';
      let partner = '', top = 0;
      columns.forEach((c) => {
        if (c === column) return;
        const fills = sample.filter((r) => isBlank(r[column]) && !isBlank(r[c])).length;
        const complements = sample.filter((r) => !isBlank(r[column]) && isBlank(r[c])).length;
        const score = fills > 0 ? fills + complements * 2 : 0;
        if (score > top) { top = score; partner = c; }
      });
      return { kind, columns: partner ? [column, partner] : [column], into: `${column}_filled` };
    }
    case 'explode':
      return { kind, column, delimiter: t.listDelimiter?.delimiter ?? ',' };
    case 'topN': {
      const base = newStep('topN', columns.filter((c) => c !== column), rows) as Extract<RecipeStep, { kind: 'topN' }>;
      return { ...base, orderBy: column, descending: true };
    }
  }
}

/** A step with every field it needs (the rest are skipped by preview, recipe panel and save alike). */
export function isComplete(s: RecipeStep): boolean {
  switch (s.kind) {
    case 'cast': return !!s.column;
    case 'parseDate': return !!s.column && !!s.into;
    case 'coalesce': return s.columns.length >= 2 && !!s.into;
    case 'explode': return !!s.column && s.delimiter !== '';
    case 'topN': return s.groupBy.length > 0 && s.n > 0;
  }
}

/** The new column a step adds (if any), for the preview header and the final "keep columns" step. */
export function createdColumn(s: RecipeStep): string | null {
  if (s.kind === 'parseDate' || s.kind === 'coalesce') return s.into || null;
  return null;
}

// ---------- preview ----------

type Row = Record<string, any>;
const blank = (v: any) => v === null || v === undefined;

const TRUE_WORDS = new Set(['true', 't', 'yes', 'y', '1']);
const FALSE_WORDS = new Set(['false', 'f', 'no', 'n', '0']);

export function castValue(v: any, to: CastTarget): any {
  if (blank(v)) return null;
  if (to === 'text') return String(v);
  if (to === 'boolean') {
    const w = String(v).trim().toLowerCase();
    return TRUE_WORDS.has(w) ? true : FALSE_WORDS.has(w) ? false : null;
  }
  const t = plainNumber(v);
  const n = t === '' ? NaN : Number(t);
  if (!isFinite(n)) return null;
  // A half goes to the even number, as pandas and polars do it: 2.5 -> 2, 3.5 -> 4.
  return to === 'integer' ? (Math.abs(n % 1) === 0.5 ? 2 * Math.round(n / 2) : Math.round(n)) : n;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function validYmd(y: number, m: number, d: number): boolean {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Text -> "YYYY-MM-DD" (or "YYYY-MM-DD HH:MM:SS" for the with-time format), null when it doesn't parse. */
export function parseDateValue(v: any, format: DateFormat): string | null {
  if (blank(v)) return null;
  const s = String(v).trim();
  let m: RegExpMatchArray | null;
  const ymd = (y: string, mo: string, d: string) => (validYmd(+y, +mo, +d) ? `${y.padStart(4, '0')}-${pad(+mo)}-${pad(+d)}` : null);
  switch (format) {
    case '%Y-%m-%d':
      m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
      return m ? ymd(m[1], m[2], m[3]) : null;
    case '%m/%d/%Y':
      m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      return m ? ymd(m[3], m[1], m[2]) : null;
    case '%d/%m/%Y':
      m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      return m ? ymd(m[3], m[2], m[1]) : null;
    case '%Y-%m-%d %H:%M:%S': {
      m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})$/);
      if (!m) return null;
      const d = ymd(m[1], m[2], m[3]);
      return d && +m[4] < 24 && +m[5] < 60 && +m[6] < 60 ? `${d} ${pad(+m[4])}:${m[5]}:${m[6]}` : null;
    }
    case 'auto':
    default:
      // ISO dates, with or without a time (the time is dropped).
      m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/);
      return m ? ymd(m[1], m[2], m[3]) : null;
  }
}

/** Non-blank values only (blanks are placed by the caller). */
function compare(a: any, b: any): number {
  const an = Number(a), bn = Number(b);
  if (typeof a !== 'boolean' && typeof b !== 'boolean' && String(a).trim() !== '' && String(b).trim() !== '' && !isNaN(an) && !isNaN(bn)) return an - bn;
  return String(a).localeCompare(String(b));
}

/** One step applied to the preview rows. */
export function applyStep(rows: Row[], s: RecipeStep): Row[] {
  if (!isComplete(s)) return rows;
  switch (s.kind) {
    case 'cast':
      return rows.map((r) => ({ ...r, [s.column]: castValue(r[s.column], s.to) }));
    case 'parseDate':
      return rows.map((r) => ({ ...r, [s.into]: parseDateValue(r[s.column], s.format) }));
    case 'coalesce':
      return rows.map((r) => {
        const hit = s.columns.find((c) => !blank(r[c]));
        return { ...r, [s.into]: hit === undefined ? null : r[hit] };
      });
    case 'explode': {
      const out: Row[] = [];
      rows.forEach((r) => {
        const v = r[s.column];
        if (blank(v)) { out.push(r); return; }
        String(v).split(s.delimiter).forEach((part) => out.push({ ...r, [s.column]: part.trim() }));
      });
      return out;
    }
    case 'topN': {
      let ordered = rows;
      if (s.orderBy) {
        // Stable sort with blanks last either way (the saved sort says nulls_last for polars; pandas does it by default).
        ordered = rows.map((r, i) => [r, i] as const)
          .sort(([a, ia], [b, ib]) => {
            const av = a[s.orderBy], bv = b[s.orderBy];
            if (blank(av) || blank(bv)) return (blank(av) ? 1 : 0) - (blank(bv) ? 1 : 0) || ia - ib;
            const c = compare(av, bv);
            return (s.descending ? -c : c) || ia - ib;
          })
          .map(([r]) => r);
      }
      const seen = new Map<string, number>();
      return ordered.filter((r) => {
        const key = JSON.stringify(s.groupBy.map((c) => r[c] ?? null));
        const n = seen.get(key) ?? 0;
        seen.set(key, n + 1);
        return n < s.n;
      });
    }
  }
}

// ---------- pipeline ops ----------

const py = (x: string) => JSON.stringify(String(x));
const pyStrList = (xs: string[]) => `[${xs.map(py).join(', ')}]`;
const pyBoolMap = () =>
  `{${[...[...TRUE_WORDS].map((w) => `${py(w)}: True`), ...[...FALSE_WORDS].map((w) => `${py(w)}: False`)].join(', ')}}`;

function castExpr(e: PipelineEngine, c: string, to: CastTarget): string {
  const plain = e === 'polars'
    ? `.str.strip_chars().str.replace(${py(CURRENCY)}, "${'${1}'}")${`.str.replace(${py(GROUP_COMMA)}, "${'${1}${2}'}")`.repeat(GROUPS)}`
    : `.str.strip().str.replace(${py(CURRENCY)}, ${py('\\1')}, regex=True)${`.str.replace(${py(GROUP_COMMA)}, ${py('\\1\\2')}, regex=True)`.repeat(GROUPS)}`;
  if (e === 'polars') {
    const s = `pl.col(${py(c)}).cast(pl.String)`;
    switch (to) {
      case 'text': return s;
      case 'decimal': return `${s}${plain}.cast(pl.Float64, strict=False)`;
      case 'integer': return `${s}${plain}.cast(pl.Float64, strict=False).round(0).cast(pl.Int64, strict=False)`;
      case 'boolean': return `${s}.str.strip_chars().str.to_lowercase().replace_strict(${pyBoolMap()}, default=None, return_dtype=pl.Boolean)`;
    }
  }
  const s = `df[${py(c)}].astype('string')`;
  switch (to) {
    case 'text': return s;
    case 'decimal': return `pd.to_numeric(${s}${plain}, errors='coerce').astype('float64')`;
    case 'integer': return `pd.to_numeric(${s}${plain}, errors='coerce').round(0).astype('Int64')`;
    case 'boolean': return `${s}.str.strip().str.lower().map(${pyBoolMap()}).astype('boolean')`;
  }
}

function parseDateExpr(e: PipelineEngine, c: string, format: DateFormat): string {
  const withTime = format === '%Y-%m-%d %H:%M:%S';
  if (e === 'polars') {
    const s = `pl.col(${py(c)}).cast(pl.String).str.strip_chars()`;
    if (format === 'auto') return `${s}.str.slice(0, 10).str.to_date("%Y-%m-%d", strict=False)`;
    return withTime ? `${s}.str.to_datetime(${py(format)}, strict=False)` : `${s}.str.to_date(${py(format)}, strict=False)`;
  }
  const s = `df[${py(c)}].astype('string').str.strip()`;
  if (format === 'auto') return `pd.to_datetime(${s}.str.slice(0, 10), format="%Y-%m-%d", errors='coerce').dt.date`;
  return withTime ? `pd.to_datetime(${s}, format=${py(format)}, errors='coerce')` : `pd.to_datetime(${s}, format=${py(format)}, errors='coerce').dt.date`;
}

/** The ops a step saves as, or null when this engine has no way to run it. */
export function stepToOps(s: RecipeStep, e: PipelineEngine): PipelineOp[] | null {
  if (!isComplete(s)) return [];
  const withPy = (name: string, code: string): PipelineOp => ({ op: 'with_columns', python_expressions: { [name]: code } });
  switch (s.kind) {
    case 'cast': return [withPy(s.column, castExpr(e, s.column, s.to))];
    case 'parseDate': return [withPy(s.into, parseDateExpr(e, s.column, s.format))];
    case 'coalesce':
      return [withPy(s.into, e === 'polars'
        ? `pl.coalesce([${s.columns.map((c) => `pl.col(${py(c)})`).join(', ')}])`
        : `df[${pyStrList(s.columns)}].bfill(axis=1).iloc[:, 0]`)];
    case 'explode':
      // pandas_pipeline has no explode op.
      if (e !== 'polars') return null;
      return [
        withPy(s.column, `pl.col(${py(s.column)}).cast(pl.String).str.split(${py(s.delimiter)}).list.eval(pl.element().str.strip_chars())`),
        { op: 'explode', columns: [s.column] },
      ];
    case 'topN': {
      const ops: PipelineOp[] = [];
      if (s.orderBy) {
        const sort: PipelineOp = { op: 'sort', by: [s.orderBy] };
        if (s.descending) sort.descending = true;
        if (e === 'polars') sort.nulls_last = true;
        ops.push(sort);
      }
      ops.push({ op: 'head_per_group', group_by: [...s.groupBy], n: s.n });
      return ops;
    }
  }
}

// ---------- recipe panel ----------

export function describeStep(s: RecipeStep): { label: string; detail?: string } {
  switch (s.kind) {
    case 'cast': return { label: `Change ${s.column} to ${CAST_LABELS[s.to].toLowerCase()}` };
    case 'parseDate': return { label: `Parse dates in ${s.column}`, detail: `${s.format === 'auto' ? 'auto' : s.format}${s.into !== s.column ? ` → ${s.into}` : ''}` };
    case 'coalesce': return { label: `First non-blank → ${s.into}`, detail: s.columns.join(', ') };
    case 'explode': return { label: `Split ${s.column} into rows`, detail: `on "${s.delimiter}"` };
    case 'topN': return { label: `Top ${s.n} per ${s.groupBy.join(', ')}`, detail: s.orderBy ? `by ${s.orderBy} ${s.descending ? '(largest first)' : '(smallest first)'}` : 'in current order' };
  }
}
