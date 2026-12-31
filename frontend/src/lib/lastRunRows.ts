import type { AssetDataPreview, AssetResult } from '@/services/api';

interface Recorded { kind: string; metadata?: { label: string; type: string; value: any }[] }

/** On Dagster+, where a step's rows can't be read from here and its last run kept none. */
export const NOTHING_KEPT = { success: false, error: 'No sample rows were kept.' } as AssetDataPreview;

const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

/** The rows of a table written as Markdown, or null when a value has a line break or a bar in it, so which cell is which can't be told. */
export function tableOf(text: string): { columns: string[]; rows: Record<string, unknown>[]; numbers: string[] } | null {
  const lines = text.trim().split('\n');
  if (lines.length < 3 || !/^\s*\|?[\s:|-]+$/.test(lines[1]) || !lines[1].includes('-')) return null;
  const head = cells(lines[0]), marks = cells(lines[1]), body = lines.slice(2).map(cells);
  if (marks.length !== head.length || body.some((r) => r.length !== head.length)) return null;
  // Without a name it only numbers the rows.
  const at = head.map((_, i) => i).filter((i) => i > 0 || head[0] !== '');
  const columns = at.map((i) => head[i]);
  if (!columns.length || new Set(columns).size !== columns.length) return null;
  const number = (i: number) => body.every((r) => r[i] === '' || r[i] === 'nan' || Number.isFinite(Number(r[i]))) && /-:$/.test(marks[i]);
  const numbers = at.filter(number);
  return {
    columns, numbers: numbers.map((i) => head[i]),
    rows: body.map((r) => Object.fromEntries(at.map((i) => [head[i], ['', 'nan', 'None'].includes(r[i]) ? null : numbers.includes(i) ? Number(r[i]) : r[i]]))),
  };
}

/** The sample a run recorded with its result. */
export function recordedRows(events: Recorded[]): AssetDataPreview | null {
  const metadata = events.find((e) => e.kind === 'materialization')?.metadata ?? [];
  const text = metadata.find((m) => /^(dagster\/)?preview$/.test(m.label) && typeof m.value === 'string')?.value;
  const table = text ? tableOf(text) : null;
  if (!table) return null;
  const all = metadata.find((m) => /^(dagster\/)?row_count$/.test(m.label))?.value;
  const count = typeof all === 'number' ? all : table.rows.length;
  return {
    success: true, data: table.rows, columns: table.columns, dtypes: Object.fromEntries(table.columns.map((c) => [c, table.numbers.includes(c) ? 'float64' : 'object'])),
    shape: [count, table.columns.length], row_count: count, column_count: table.columns.length, error: null, sample_limit: table.rows.length, from_last_run: true, sample: true,
  };
}

/** A step that reads a real database can't be worked out again just to look at it. If it ran with the settings it has now, what that
 *  run saved is shown, or the sample it recorded when the rest is kept somewhere else. After a change, or a run that failed, people
 *  need to see what is wrong instead. */
export async function orLastRun(live: AssetDataPreview, about: () => Promise<AssetResult>, saved: () => Promise<AssetDataPreview>, recorded: () => Promise<AssetDataPreview | null>): Promise<AssetDataPreview> {
  if (live.success) return live;
  try {
    const { last_run } = await about();
    if (last_run?.status !== 'success' || last_run.settings_changed !== false) return live;
    const rows = await saved().catch(() => null);
    return rows?.success ? { ...rows, from_last_run: true } : (await recorded()) ?? live;
  } catch {
    return live;
  }
}
