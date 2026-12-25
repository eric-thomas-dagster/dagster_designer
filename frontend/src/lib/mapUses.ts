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

type Kind = 'tool' | 'connection';

/** One thing a step uses, or in `names` all that didn't fit. */
export interface Use {
  names: string[]; kind: Kind;
  /** The connections it uses in turn, and those they use. */
  through: string[];
}

/** What one step uses, as a list attached under it: one list, so its rows don't read as a chain. */
export interface UseList {
  id: string;
  /** The step it belongs to. */
  on: string;
  uses: Use[]; x: number; y: number; width: number; height: number;
}

export interface MapUses {
  lists: UseList[];
  /** From a knowledge base or graph that has its own box on the map to the agent that can use it. */
  lines: { id: string; from: string; to: string }[];
  /** Whether any step on the map uses a connection, shown or not. */
  hasConnections: boolean;
}

/** Between a step and its list: hardly anything, so it's clear whose it is. */
const DROP = 3;
export const ROW = 18;
/** The most that fit between the last step of a group and the group's frame. The rest share the last row. */
const MOST = 3;
/** Kept clear under a list, before the next step. */
const CLEAR = 16;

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
  const out: MapUses = { lists: [], lines: [], hasConnections: false };
  const boxOf = new Map(boxes.map((b) => [b.assetKey, b]));
  const byComponent = new Map<string, MapBox[]>();
  boxes.forEach((b) => { if (b.componentId) byComponent.set(b.componentId, [...(byComponent.get(b.componentId) ?? []), b]); });
  const known = new Set(connectionsIn(components).map((c) => c.key));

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
        const there = boxOf.get(name);
        if (there) out.lines.push({ id: `uses:${there.id}>${box.id}`, from: there.id, to: box.id });
        else use(box, name, 'tool');
      });
    }
    const own = byComponent.get(c.id) ?? [];
    if (!own.length) continue;
    const used = connectionsUsed(a, known);
    if (used.length) out.hasConnections = true;
    if (showConnections) used.forEach((name) => own.forEach((box) => use(box, name, 'connection')));
  }

  const chains = new Map<string, string[]>();
  const through = (name: string) => {
    if (!showConnections) return [];
    if (!chains.has(name)) chains.set(name, usedThrough(components, name, known));
    return chains.get(name)!;
  };
  for (const [box, uses] of under) {
    const bottom = box.y + box.height;
    const next = Math.min(...boxes.filter((b) => b.y >= bottom && b.x < box.x + box.width && b.x + b.width > box.x).map((b) => b.y));
    const rows = Math.max(1, Math.min(MOST, Math.floor((next - bottom - DROP - CLEAR) / ROW)));
    const shown = uses.length > rows ? rows - 1 : uses.length;
    const list: Use[] = uses.slice(0, shown).map((u) => ({ names: [u.name], kind: u.kind, through: through(u.name) }));
    const left = uses.slice(shown);
    if (left.length) list.push({ names: left.map((u) => u.name), kind: left[0].kind, through: [...new Set(left.flatMap((u) => through(u.name)))] });
    out.lists.push({ id: `uses:${box.id}`, on: box.id, uses: list, x: box.x, y: bottom + DROP, width: box.width, height: list.length * ROW + 2 });
  }
  return out;
}

/** What arranging the map needs: what belongs left of an agent although it isn't a dependency, and the room to keep under steps for the
 * longest list. The same under each, so that steps in a row stay level and the lines between them straight. */
export function usesForLayout(components: ComponentInstance[], steps: Pick<MapBox, 'id' | 'assetKey' | 'componentId'>[], showConnections: boolean) {
  const { lines, lists } = mapUses(components, steps.map((s, i) => ({ ...s, x: i * 1000, y: 0, width: 200, height: 100 })), showConnections);
  return { edges: lines.map((l) => ({ source: l.from, target: l.to })), room: Math.max(0, ...lists.map((l) => l.height + DROP)) };
}
