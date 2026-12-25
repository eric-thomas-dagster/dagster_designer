/**
 * What the steps on the map use besides the data they read: the tools, knowledge bases and graphs an agent may call, and
 * the connections any step signs in with. Dagster's graph shows neither, because they aren't dependencies. Worked out
 * from the settings each time and drawn over the map, so they are never saved with it.
 */
import { isAgentFlow, stepsOf } from './agentFlow';
import { callsOf, isAgent, lookupsIn, toolFor } from './agentLookups';
import { connectionsIn } from './connectionChoices';
import type { ComponentInstance } from '@/types';

export interface MapBox { id: string; assetKey: string; componentId?: string; x: number; y: number; width: number; height: number }

/** `agent`: the other way round, on a knowledge base or graph: the agents that can use it. */
type Kind = 'tool' | 'connection' | 'agent';

/** One thing a step uses, attached to that step. The same thing under another step is another tag. */
export interface UseTag {
  id: string; names: string[]; kind: Kind;
  /** The connections it uses in turn, and those they use. */
  through: string[];
  more: number; x: number; y: number; width: number;
}

export interface MapUses {
  tags: UseTag[];
  /** Whether any step on the map uses a connection, shown or not. */
  hasConnections: boolean;
}

/** Between a step and its tags: hardly anything, so it's clear whose they are. */
const DROP = 3;
const ROW = 24;
/** Kept clear under the tags, before the next step. */
const CLEAR = 16;
/** Room under the last step of a group, before its frame. */
const FRAME = 68;

/** The saved connections these settings name. The servers of an agent count as its tools instead. */
export function connectionsUsed(settings: unknown, known: Set<string>, setting = ''): string[] {
  if (Array.isArray(settings)) return [...new Set(settings.flatMap((v) => connectionsUsed(v, known, setting)))];
  if (settings && typeof settings === 'object') return [...new Set(Object.entries(settings).flatMap(([k, v]) => connectionsUsed(v, known, k)))];
  return typeof settings === 'string' && known.has(settings) && setting.includes('resource') && !setting.includes('server_resource') ? [settings] : [];
}

/** The connections a tool or connection uses itself, and so on down. One that leads back to itself is listed once. */
export function usedThrough(components: ComponentInstance[], name: string, known: Set<string>): string[] {
  const lookup = lookupsIn(components).find((l) => l.assetName === name);
  const settingsOf = (key: string) => (key === name && lookup && toolFor(components, lookup))
    || components.find((c) => c.attributes?.resource_key === key && /resource|io.?manager|server/i.test(c.component_type) || c.attributes?.mcp_server_resource_key === key)?.attributes;
  const found: string[] = [];
  const follow = (key: string) => connectionsUsed(settingsOf(key) ?? {}, known).forEach((next) => {
    if (next === name || found.includes(next)) return;
    found.push(next);
    follow(next);
  });
  follow(name);
  return found;
}

export function mapUses(components: ComponentInstance[], boxes: MapBox[], showConnections: boolean): MapUses {
  const out: MapUses = { tags: [], hasConnections: false };
  const boxOf = new Map(boxes.map((b) => [b.assetKey, b]));
  const byComponent = new Map<string, MapBox[]>();
  boxes.forEach((b) => { if (b.componentId) byComponent.set(b.componentId, [...(byComponent.get(b.componentId) ?? []), b]); });
  const known = new Set(connectionsIn(components).map((c) => c.key));

  const usedBy = new Map<MapBox, string[]>();
  const under = new Map<MapBox, { name: string; kind: Kind }[]>();
  const use = (box: MapBox, name: string, kind: Kind) => {
    under.set(box, [...(under.get(box) ?? []), { name, kind }]);
  };
  for (const c of components) {
    const a = c.attributes ?? {};
    const agents = isAgentFlow(c.component_type) ? stepsOf(a).map((s) => ({ key: `${a.asset_name_prefix}_${s.id}`, settings: s as Record<string, any> }))
      : isAgent(c.component_type) ? [{ key: String(a.asset_name), settings: a }] : [];
    for (const agent of agents) {
      const box = boxOf.get(agent.key);
      if (box) callsOf(components, agent.settings).forEach((name) => {
        use(box, name, 'tool');
        const there = boxOf.get(name);
        if (there) usedBy.set(there, [...(usedBy.get(there) ?? []), agent.key]);
      });
    }
    const own = byComponent.get(c.id) ?? [];
    if (!own.length) continue;
    const used = connectionsUsed(a, known);
    if (used.length) out.hasConnections = true;
    if (showConnections) used.forEach((name) => own.forEach((box) => use(box, name, 'connection')));
  }

  usedBy.forEach((_, box) => { if (!under.has(box)) under.set(box, []); });
  const chains = new Map<string, string[]>();
  const through = (name: string) => {
    if (!showConnections) return [];
    if (!chains.has(name)) chains.set(name, usedThrough(components, name, known));
    return chains.get(name)!;
  };
  for (const [box, uses] of under) {
    // As many rows as fit above the next step: one to a row, or two when there are more. The last tag stands for any that are left.
    const bottom = box.y + box.height;
    const next = Math.min(bottom + FRAME, ...boxes.filter((b) => b.y >= bottom && b.x < box.x + box.width && b.x + b.width > box.x).map((b) => b.y));
    const rows = Math.max(1, Math.floor((next - bottom - DROP - CLEAR) / ROW));
    const agents = usedBy.get(box) ?? [];
    const perRow = uses.length + (agents.length ? 1 : 0) <= rows ? 1 : 2;
    const room = rows * perRow - (agents.length ? 1 : 0);
    const shown = uses.length > room ? room - 1 : uses.length;
    const tags: Pick<UseTag, 'names' | 'kind' | 'more' | 'through'>[] = uses.slice(0, shown).map((u) => ({ names: [u.name], kind: u.kind, more: 0, through: through(u.name) }));
    const left = uses.slice(shown);
    if (left.length) tags.push({ names: left.map((u) => u.name), kind: left[0].kind, more: left.length, through: [...new Set(left.flatMap((u) => through(u.name)))] });
    if (agents.length) tags.push({ names: agents, kind: 'agent', more: 0, through: [] });
    tags.forEach((tag, i) => {
      const alone = perRow === 1 || (i === tags.length - 1 && i % 2 === 0);
      const width = alone ? box.width : (box.width - 6) / 2;
      out.tags.push({ id: `uses:${box.id}:${i}`, ...tag, x: box.x + (i % perRow) * (width + 6), y: bottom + DROP + Math.floor(i / perRow) * ROW, width });
    });
  }
  return out;
}
