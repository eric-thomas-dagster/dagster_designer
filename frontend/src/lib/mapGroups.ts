import { layoutLeftToRight } from './graphLayout';

/**
 * Asset groups on the map. A Dagster+ deployment has many code locations, and "ingestion" in one has nothing to do with
 * "ingestion" in another: drawn as one box they tie projects together that share no data.
 */
type Drawn = { data?: any };

/** Gives the groups whose name several code locations use a name of their own on the map. */
export function tellGroupsApart<N extends Drawn>(nodes: N[]): N[] {
  const locations = new Map<string, Set<string>>();
  for (const { data } of nodes) {
    if (!data?.group_name || !data.code_location) continue;
    if (!locations.has(data.group_name)) locations.set(data.group_name, new Set());
    locations.get(data.group_name)!.add(data.code_location);
  }
  return nodes.map((n) => (n.data?.code_location && (locations.get(n.data.group_name)?.size ?? 0) > 1
    ? { ...n, data: { ...n.data, map_group: `${n.data.group_name} · ${n.data.code_location}` } }
    : n));
}

/** The box on the map something is in. */
export const mapGroup = (n: Drawn): string | undefined => n.data?.map_group ?? n.data?.group_name;

/** What a line between two things on the map stands for, shown when pointing at it. Two groups that feed each other share one line. */
export function lineWords(from: string, to: string, there: number, back = 0): string {
  const name = (id: string) => id.replace(/^__group__::/, '');
  const say = (a: string, b: string, n: number) => `${name(a)} → ${name(b)}: ${n} connection${n === 1 ? '' : 's'}`;
  return [say(from, to, there), ...(back ? [say(to, from, back)] : [])].join('\n');
}

export interface GroupBox { id: string; width: number; height: number }

/**
 * Where each group goes on the map. `before`: the groups each one takes data from, and over how many lines. Groups that share data are placed together, left to right, as a small map of their own.
 * Those small maps go in rows, so the lines of one project never run through another's. Groups that share nothing come last.
 */
export function placeGroups(groups: GroupBox[], before: Record<string, Map<string, number>>, gapX: number, gapY: number): Record<string, { x: number; y: number }> {
  const box = new Map(groups.map((g) => [g.id, g]));
  const next = new Map<string, Set<string>>(groups.map((g) => [g.id, new Set()]));
  const edges: { source: string; target: string }[] = [];
  for (const { id } of groups) for (const [from, lines] of before[id] ?? []) {
    if (from === id || !box.has(from)) continue;
    for (let i = 0; i < Math.min(lines, 50); i++) edges.push({ source: from, target: id });
    next.get(from)!.add(id); next.get(id)!.add(from);
  }
  const seen = new Set<string>();
  const maps: { pos: Map<string, { x: number; y: number }>; width: number; height: number; size: number }[] = [];
  for (const first of groups.map((g) => g.id).sort()) {
    if (seen.has(first)) continue;
    const ids = [first];
    seen.add(first);
    for (let i = 0; i < ids.length; i++) for (const id of next.get(ids[i])!) if (!seen.has(id)) { seen.add(id); ids.push(id); }
    const inside = new Set(ids);
    const own = ids.map((id) => box.get(id)!);
    const pos = layoutLeftToRight(own, edges.filter((e) => inside.has(e.source)), undefined, gapX);
    maps.push({
      pos, size: ids.length,
      width: Math.max(...own.map((g) => pos.get(g.id)!.x + g.width)), height: Math.max(...own.map((g) => pos.get(g.id)!.y + g.height)),
    });
  }
  maps.sort((a, b) => Number(a.size === 1) - Number(b.size === 1) || b.height - a.height);
  const area = maps.reduce((sum, m) => sum + (m.width + gapX) * (m.height + gapY), 0);
  const across = Math.max(...maps.map((m) => m.width), Math.sqrt(area * 1.7));
  const out: Record<string, { x: number; y: number }> = {};
  let x = 0, y = 0, tallest = 0, wasLinked = true;
  for (const m of maps) {
    const linked = m.size > 1;
    if (x > 0 && (x + m.width > across || linked !== wasLinked)) { y += tallest + gapY * (linked || wasLinked ? 2 : 1); x = 0; tallest = 0; }
    for (const [id, p] of m.pos) out[id] = { x: x + p.x, y: y + p.y };
    x += m.width + gapX;
    tallest = Math.max(tallest, m.height);
    wasLinked = linked;
  }
  return out;
}
