/** The choices made while setting up what to watch in a database, apart from the screen that shows them. */
import type { Connection, LookedAt, WatchCheck, WatchColumn, WatchTable } from '@/services/api';

/** The databases whose tables can be listed through a connection (the backend's WATCHABLE), by their id in the library. */
export const DATABASES = ['duckdb_resource', 'postgres_resource', 'snowflake_resource'];
export const listsTables = (c: Pick<Connection, 'component_type' | 'keys'>): boolean =>
  /(Postgres|Snowflake|DuckDB)ResourceComponent$/.test(c.component_type) && c.keys.every((k) => k.filled_in);

export const tableId = (t: { schema: string; name: string }): string => `${t.schema}\u0000${t.name}`;

/** A table that is only here to be checked ("Watch a database"): nothing in this project makes it. */
export const isWatchedTable = (data: { is_executable?: unknown; source?: unknown } | null | undefined): boolean =>
  data?.is_executable === false && /[\\/]defs[\\/]watch_[^\\/]+[\\/]/.test(String(data.source ?? ''));

/** Tables by schema, only the ones whose name or schema has the text in it. */
export function bySchema(tables: WatchTable[], search: string): [string, WatchTable[]][] {
  const q = search.trim().toLowerCase();
  const groups = new Map<string, WatchTable[]>();
  for (const t of tables) {
    if (q && !`${t.schema}.${t.name}`.toLowerCase().includes(q)) continue;
    groups.set(t.schema, [...(groups.get(t.schema) ?? []), t]);
  }
  return [...groups];
}

/** "1.2 million rows", "340 rows"; nothing when the database doesn't know, as for a view. */
export function rowsInWords(rows: number | null | undefined): string {
  if (rows == null) return '';
  if (rows >= 1e9) return `${+(rows / 1e9).toFixed(1)} billion rows`;
  if (rows >= 1e6) return `${+(rows / 1e6).toFixed(1)} million rows`;
  return `${rows.toLocaleString('en-US')} ${rows === 1 ? 'row' : 'rows'}`;
}

/** Tables looked at together: enough to not start over for each, few enough to show that it moves. */
export const inBatches = <T,>(items: T[], size = 5): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/** A check that is on but looks at nothing, like "never blank" without a column, doesn't count. */
export const isUsed = (c: WatchCheck): boolean => c.on && (c.kind !== 'blank' || !!c.columns?.some((x) => x.on));

export const checkCount = (tables: LookedAt[]): number => tables.reduce((n, t) => n + t.checks.filter(isUsed).length, 0);

export function withCheck(tables: LookedAt[], id: string, check: string, patch: Partial<WatchCheck>): LookedAt[] {
  return tables.map((t) => (tableId(t) === id ? { ...t, checks: t.checks.map((c) => (c.id === check ? { ...c, ...patch } : c)) } : t));
}

/** With a check someone made. The same one again, like "always one of these" with other values, replaces the first. */
export const withAdded = (tables: LookedAt[], id: string, check: WatchCheck): LookedAt[] =>
  tables.map((t) => (tableId(t) === id ? { ...t, checks: [...t.checks.filter((c) => c.id !== check.id), check] } : t));

export interface CheckKind { id: string; label: string; hint: string }
/** The checks someone can add to a watched table, in plain words. */
export const CHECK_KINDS: CheckKind[] = [
  { id: 'between', label: 'A number stays in a range', hint: 'Like an amount that is never below 0' },
  { id: 'values', label: 'Only certain values', hint: 'Like a status that is paid, open or late' },
  { id: 'filled', label: 'Rarely blank', hint: 'At most a few rows without a value' },
  { id: 'unique', label: 'No repeats', hint: 'No two rows have the same value' },
  { id: 'looks', label: 'Looks like an email, a phone number…', hint: 'Text has the right form' },
  { id: 'found', label: 'Is in another table', hint: 'Like every order’s customer in customers' },
  { id: 'order', label: 'One date comes before another', hint: 'Like shipped never before ordered' },
  { id: 'usual', label: 'About as much as usual', hint: 'This week compared to the four before' },
  { id: 'columns', label: 'No column disappears', hint: 'All columns it has today stay' },
  { id: 'sql', label: 'Something else, with SQL', hint: 'Your own query that finds wrong rows' },
];

/** The columns a kind of check can look at. */
export function columnsFor(kind: string, columns: WatchColumn[]): WatchColumn[] {
  const families: Record<string, string[]> = { between: ['number'], looks: ['text'], order: ['time'] };
  return families[kind] ? columns.filter((c) => families[kind].includes(c.family)) : columns;
}

/** The kinds this table has columns for. */
export const kindsFor = (columns: WatchColumn[]): CheckKind[] => CHECK_KINDS.filter((k) =>
  k.id === 'order' ? columnsFor('order', columns).length > 1 : k.id === 'usual' ? columns.some((c) => c.family === 'time') : k.id === 'sql' || columnsFor(k.id, columns).length > 0);

/** How the checks of the latest run went, in words. `since`: results from before then are old ones. */
export function resultsInWords(monitors: { target_asset_keys: string[]; label: string; description?: string | null; last_status?: string | null; last_run_at?: string | null }[], checks: string[], since: number): { done: number; failed: string[]; broken: string[]; words: string } {
  const mine = new Set(checks);
  const now = monitors.filter((m) => m.target_asset_keys.some((k) => mine.has(`${k}:${m.label}`)) && m.last_run_at && Date.parse(m.last_run_at) >= since);
  const named = (m: (typeof now)[number]) => `${m.target_asset_keys[0]?.split('/').pop()}: ${m.description || m.label}`;
  const status = (m: (typeof now)[number]) => (m.last_status ?? '').toLowerCase();
  const broken = now.filter((m) => status(m) === 'error').map(named);
  const failed = now.filter((m) => !['pass', 'success', 'error'].includes(status(m))).map(named);
  const of = `of ${checks.length} ${checks.length === 1 ? 'check' : 'checks'}`;
  const words = now.length < checks.length ? `Checked ${now.length} of ${checks.length}…`
    : [failed.length && `${failed.length} ${of} found a problem.`, broken.length && `${broken.length} ${of} couldn’t run.`].filter(Boolean).join(' ')
      || (checks.length === 1 ? 'The check passed.' : `All ${checks.length} checks passed.`);
  return { done: now.length, failed, broken, words };
}
