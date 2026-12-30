import { partitionsApi, type BackfillRequest, type PartitionInfoResponse } from '@/services/api';
import { classifyStatus } from './status';

interface Box { id: string; node_kind?: string; data?: any }
interface Graph { nodes: Box[]; edges: { source: string; target: string }[] }

export interface StepsForPart {
  /** What to run, earlier steps first. */
  keys: string[];
  /** Earlier steps split another way (weeks before days): one run can't make both, so what they last made is used. */
  leftOut: string[];
  /** Earlier steps that only need some of the days asked for, and which. */
  only: Record<string, PartRange[]>;
}

export interface PartRange { start: string; end: string }

/** The days (or weeks, regions, ...) a request asks for. */
export function rangesOf(r: BackfillRequest): PartRange[] {
  return [...(r.partition_ranges ?? []), ...(r.partition_range ? [r.partition_range] : []), ...(r.partition_selection ?? []).map((k) => ({ start: k, end: k }))];
}

/** The asked-for parts a step has not made yet. A range outside the listed keys (a very long list is cut) is kept whole. */
function stillNeeded(keys: { key: string; status: string }[], asked: PartRange[]): PartRange[] {
  const at = new Map(keys.map((k, i) => [k.key, i]));
  const need = new Set<number>();
  const whole: PartRange[] = [];
  for (const r of asked) {
    const from = at.get(r.start); const to = at.get(r.end);
    if (from === undefined || to === undefined) { whole.push(r); continue; }
    for (let i = from; i <= to; i++) if (keys[i].status !== 'materialized') need.add(i);
  }
  const out: PartRange[] = [];
  let last = -2;
  for (const i of [...need].sort((a, b) => a - b)) {
    if (i === last + 1) out[out.length - 1].end = keys[i].key; else out.push({ start: keys[i].key, end: keys[i].key });
    last = i;
  }
  return [...whole, ...out];
}

/** One run can only cover steps that are split exactly the same way. */
const sameSplit = (a?: PartitionInfoResponse, b?: PartitionInfoResponse) => JSON.stringify(a?.partitions_def) === JSON.stringify(b?.partitions_def);

/** The steps to run with some days (or weeks, regions, ...) of `target`: itself and the ones before it. `all` takes every one
 *  of them. `missing` takes those that have nothing to read yet, where a step kept apart by day needs those same days. */
export async function stepsForParts(projectId: string, graph: Graph, target: string, asked: PartRange[], which: 'all' | 'missing'): Promise<StepsForPart> {
  const alone = { keys: [target], leftOut: [], only: {} };
  const keyOf = (b: Box) => String(b.data?.asset_key || b.id);
  const boxes = new Map(graph.nodes.filter((n) => (n.node_kind ?? n.data?.node_kind ?? 'asset') === 'asset').map((n) => [n.id, n]));
  const start = [...boxes.values()].find((b) => keyOf(b) === target);
  const before = (id: string) => graph.edges.filter((e) => e.target === id).map((e) => boxes.get(e.source)).filter((b): b is Box => !!b);
  if (!start || !before(start.id).length) return alone;

  let splits: Record<string, PartitionInfoResponse>;
  try { splits = await partitionsApi.getPartitionSummary(projectId); } catch { return alone; }

  const only: Record<string, PartRange[]> = {};
  const made = async (b: Box): Promise<boolean> => {
    if (!splits[keyOf(b)]?.is_partitioned) return classifyStatus(b.data?.last_run_status) === 'success';
    try {
      const status = await partitionsApi.getPartitionStatus(projectId, keyOf(b));
      if (!status.is_partitioned || !status.supported || !asked.length) return false;
      const need = stillNeeded(status.keys, asked);
      if (need.length) only[keyOf(b)] = need;
      return !need.length;
    } catch { return false; }
  };

  const keys: string[] = [];
  const leftOut: string[] = [];
  const seen = new Set([start.id]);
  const visit = async (b: Box): Promise<void> => {
    for (const up of before(b.id)) {
      if (seen.has(up.id)) continue;
      seen.add(up.id);
      const d = up.data || {};
      if (d.is_executable === false || d.is_external || d.is_observable || d.is_source) continue; // made somewhere else
      const split = splits[keyOf(up)];
      if (split?.is_partitioned && !sameSplit(split, splits[target])) { leftOut.push(keyOf(up)); continue; }
      if (which === 'missing' && await made(up)) continue;
      await visit(up);
    }
    keys.push(keyOf(b));
  };
  await visit(start);
  return { keys, leftOut, only };
}

/** The same for a single day. */
export const stepsForPart = (projectId: string, graph: Graph, target: string, part: string, which: 'all' | 'missing') =>
  stepsForParts(projectId, graph, target, [{ start: part, end: part }], which);

export function leftOutNote(leftOut: string[], target: string): string {
  const one = leftOut.length === 1;
  return `${leftOut.join(', ')} ${one ? "isn't" : "aren't"} split the same way as ${target}, so ${one ? 'it' : 'they'} won't run now. Run ${one ? 'it' : 'each one'} on its own if it needs refreshing.`;
}
