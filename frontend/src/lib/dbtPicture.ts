/** What the picture of a dbt project shows, and where. */
import { layoutLeftToRight } from './graphLayout';

export interface DbtModelLike { unique_id: string; resource_type?: string | null; materialization?: string | null; depends_on_nodes?: string[] | null; tests?: unknown[] | null }
export interface DbtBox { id: string; kind: string; title: string; detail: string; /** Its whole name in dbt. */ full: string; model?: any; /** Whether a line comes in, and goes out. */ before: boolean; after: boolean; x: number; y: number }
export const DBT_BOX = { width: 230, height: 56 };

const HOW: Record<string, string> = { view: 'View', table: 'Table', incremental: 'Table, adds new rows', ephemeral: 'Part of the next model', materialized_view: 'Materialized view' };

/** "source.shop.raw.orders" is the table `orders` of the source `raw`; "model.shop.orders" the model `orders`. */
export function dbtName(uid: string, m?: DbtModelLike): { kind: string; title: string; detail: string } {
  const [first, , ...rest] = uid.split('.');
  const kind = m?.resource_type || first;
  if (kind === 'source') return { kind, title: rest[rest.length - 1] ?? uid, detail: rest.length > 1 ? `Source ${rest[0]}` : 'Source' };
  const tests = m?.tests?.length ?? 0;
  const what = kind === 'seed' ? 'Seed file' : kind === 'snapshot' ? 'Snapshot' : HOW[m?.materialization ?? ''] ?? (m?.materialization || 'Model');
  return { kind, title: rest.join('.') || uid, detail: what + (tests ? `, ${tests} ${tests === 1 ? 'test' : 'tests'}` : '') };
}

/**
 * The same for a very big project, where working out the best place for every box takes too long: a column for how many steps come
 * before, and in it each box close to what it reads.
 */
function inColumns(ids: string[], lines: Array<{ source: string; target: string }>): Map<string, { x: number; y: number }> {
  const reads = new Map<string, string[]>(ids.map((id) => [id, []]));
  const waiting = new Map(ids.map((id) => [id, 0]));
  const next = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const l of lines) { reads.get(l.target)!.push(l.source); next.get(l.source)!.push(l.target); waiting.set(l.target, waiting.get(l.target)! + 1); }
  const column = new Map(ids.map((id) => [id, 0]));
  for (let ready = ids.filter((id) => !waiting.get(id)); ready.length;) {
    const then: string[] = [];
    for (const id of ready) for (const n of next.get(id)!) {
      column.set(n, Math.max(column.get(n)!, column.get(id)! + 1));
      waiting.set(n, waiting.get(n)! - 1);
      if (!waiting.get(n)) then.push(n);
    }
    ready = then;
  }
  const columns: string[][] = [];
  for (const id of ids) (columns[column.get(id)!] ??= []).push(id);
  const at = new Map<string, { x: number; y: number }>();
  const step = DBT_BOX.height + 30;
  columns.forEach((col, c) => {
    const wanted = (id: string) => { const ys = reads.get(id)!.flatMap((r) => at.get(r)?.y ?? []); return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : 0; };
    col.map((id) => ({ id, y: wanted(id) })).sort((a, b) => a.y - b.y || a.id.localeCompare(b.id))
      .forEach(({ id }, i) => at.set(id, { x: c * (DBT_BOX.width + 120), y: (i - (col.length - 1) / 2) * step }));
  });
  return at;
}

/** Every model, and whatever they read that isn't one (a source), left to right. */
export function dbtPicture(models: DbtModelLike[]): { boxes: DbtBox[]; lines: Array<{ source: string; target: string }> } {
  const known = new Map(models.map((m) => [m.unique_id, m]));
  const ids = [...new Set(models.flatMap((m) => [m.unique_id, ...(m.depends_on_nodes ?? [])]))];
  const lines = models.flatMap((m) => [...new Set(m.depends_on_nodes ?? [])].filter((d) => d !== m.unique_id).map((d) => ({ source: d, target: m.unique_id })));
  const at = ids.length > 300 ? inColumns(ids, lines) : layoutLeftToRight(ids.map((id) => ({ id, ...DBT_BOX })), lines, undefined, 70);
  const from = new Set(lines.map((l) => l.source)); const to = new Set(lines.map((l) => l.target));
  return { lines, boxes: ids.map((id) => ({ id, full: id, model: known.get(id), ...dbtName(id, known.get(id)), before: to.has(id), after: from.has(id), ...(at.get(id) ?? { x: 0, y: 0 }) })) };
}
