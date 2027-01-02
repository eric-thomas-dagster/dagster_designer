import type { AssetDataPreview, AssetResult } from '@/services/api';

interface Recorded { ts?: string; kind: string; metadata?: { label: string; type: string; value: any }[] }

/** On Dagster+, where a step's rows can't be read from here and its last run kept none. */
export const NOTHING_KEPT = { success: false, error: 'No sample rows were kept.' } as AssetDataPreview;

/** On Dagster+, where the last run did record something, but not as rows that can be read back. */
export const NOT_ROWS = { success: false, error: 'The sample it kept can’t be shown as rows.' } as AssetDataPreview;

const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

/** The rows of a table written as Markdown, or null when which value belongs where can't be told. Its columns have a fixed width,
 *  so they are read by position (a value can have a bar in it), and a value with line breaks takes several lines. */
export function tableOf(text: string): { columns: string[]; rows: Record<string, unknown>[]; numbers: string[] } | null {
  const lines = text.trim().split('\n');
  if (lines.length < 3 || !/^\s*\|?[\s:|-]+$/.test(lines[1]) || !lines[1].includes('-')) return null;
  const marks = cells(lines[1]), bars = [...lines[1]].flatMap((c, i) => (c === '|' ? [i] : []));
  const read = (line: string): string[] | null => {
    const chars = [...line];
    if (bars.length === marks.length + 1 && chars.length === [...lines[1]].length && bars.every((i) => chars[i] === '|')) return marks.map((_, i) => chars.slice(bars[i] + 1, bars[i + 1]).join('').trim());
    const split = cells(line);
    return split.length === marks.length ? split : null;
  };
  const head = read(lines[0]), body = lines.slice(2).map(read);
  if (!head || body.some((r) => !r)) return null;
  // A line that goes on with the row above has nothing in the row numbers, or in a column of numbers, which always says something.
  const right = marks.findIndex((m, i) => /-:$/.test(m) && !m.startsWith(':') && body[0]![i] !== '');
  const rows: string[][] = [];
  for (const line of body as string[][]) {
    if (right >= 0 && line[right] === '' && rows.length) rows[rows.length - 1] = rows[rows.length - 1].map((v, i) => (line[i] ? `${v}\n${line[i]}` : v));
    else if (right < 0 && line[0] === '') return null;
    else rows.push([...line]);
  }
  // Without a name it only numbers the rows.
  const at = head.map((_, i) => i).filter((i) => i > 0 || head[0] !== '');
  const columns = at.map((i) => head[i]);
  if (!columns.length || new Set(columns).size !== columns.length) return null;
  const numbers = at.filter((i) => /-:$/.test(marks[i]) && rows.every((r) => r[i] === '' || r[i] === 'nan' || Number.isFinite(Number(r[i]))));
  return {
    columns, numbers: numbers.map((i) => head[i]),
    rows: rows.map((r) => Object.fromEntries(at.map((i) => [head[i], ['', 'nan', 'None'].includes(r[i]) ? null : numbers.includes(i) ? Number(r[i]) : r[i]]))),
  };
}

/** What a live step kept: a sample, else the table it wrote, else nothing. */
export function keptBy(events: Recorded[]): AssetDataPreview {
  const sample = recordedRows(events);
  if (sample?.success) return sample;
  const run = events.find((e) => e.kind === 'materialization');
  const table = run?.metadata?.find((m) => m.label === 'dagster/table_name')?.value;
  return typeof table === 'string' && table ? { ...NOTHING_KEPT, live_table: table, live_run: run?.ts } : sample ?? NOTHING_KEPT;
}

/** The same, and a step that has run but whose run named no table is asked what it makes. */
export async function keptOrTable(events: Recorded[], makes: () => Promise<string | null>): Promise<AssetDataPreview> {
  const kept = keptBy(events), run = events.find((e) => e.kind === 'materialization');
  if (kept.success || kept.live_table || !run) return kept;
  const table = await makes().catch(() => null);
  return table ? { ...NOTHING_KEPT, live_table: table, live_run: run.ts } : kept;
}

/** Rows somebody already read from the table stay, until the step has run again. */
export const stillGood = (before: AssetDataPreview | undefined, now: AssetDataPreview) => (before?.success && now.live_table && before.live_table === now.live_table && before.live_run === now.live_run ? before : now);

/** The sample a run recorded with its result. */
export function recordedRows(events: Recorded[]): AssetDataPreview | null {
  const metadata = events.find((e) => e.kind === 'materialization')?.metadata ?? [];
  const text = metadata.find((m) => /^(dagster\/)?preview$/.test(m.label) && typeof m.value === 'string')?.value;
  if (!text) return null;
  const table = tableOf(text);
  const all = metadata.find((m) => /^(dagster\/)?row_count$/.test(m.label))?.value;
  if (!table || (typeof all === 'number' && table.rows.length > all)) return NOT_ROWS;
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
    return rows?.success ? { ...rows, from_last_run: true } : await recorded().then((r) => (r?.success ? r : live));
  } catch {
    return live;
  }
}
