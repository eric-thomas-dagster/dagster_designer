/**
 * What the steps on the map use besides the data they read: the tools, knowledge bases and graphs an agent may call, and
 * the connections any step signs in with. Dagster's graph shows neither, because they aren't dependencies. Worked out
 * from the settings each time and drawn over the map, so they are never saved with it.
 */
import { isAgentFlow, stepsOf } from './agentFlow';
import { callsOf, isAgent, lookupsIn, toolFor } from './agentLookups';
import { connectionsIn } from './connectionChoices';
import type { ComponentInstance } from '@/types';

/** `resources`: what a step on Dagster+ says it uses, as its settings aren't known here. `reaches`: what those use in turn. */
export interface MapBox { id: string; assetKey: string; componentId?: string; resources?: string[]; reaches?: Record<string, string[]>; x: number; y: number; width: number; height: number }

type Kind = 'tool' | 'connection';

/** One thing a step uses, or in `names` all that didn't fit. */
export interface Use {
  names: string[]; kind: Kind;
  /** The connections it uses in turn, and those they use. */
  through: string[];
  label: string;
  /** The tags that didn't fit, on the one that stands for them. */
  rest?: string[];
  /** Within the row. */
  x: number; width: number;
}

/** What one step uses: a row of tags under it, each on its own line from the step. One level, as a tag under another reads as depending on it. */
export interface UseList {
  id: string;
  /** The step it belongs to. */
  on: string;
  uses: Use[]; x: number; y: number; width: number; height: number;
  /** Where in the row the lines start: the middle of the step. */
  from: number;
}

export interface MapUses {
  lists: UseList[];
  /** From a knowledge base or graph that has its own box on the map to the agent that can use it. */
  lines: { id: string; from: string; to: string }[];
  /** Whether any step on the map uses a connection, shown or not. */
  hasConnections: boolean;
}

/** How long the lines from a step down to its tags are. */
const DROP = 22;
export const TAG = 20;
const GAP = 4;
/** How far a row may stick out on either side of its step: less than the group's frame does. */
const SIDE = 58;
/** A tag is still readable at this width. */
const SHORT = 60;
/** A tag's icon and edges, and about what a letter takes. */
export const tagWidth = (label: string) => Math.ceil(36 + label.length * 6.8);

/** The saved connections these settings name. The servers of an agent count as its tools instead. */
export function connectionsUsed(settings: unknown, known: Set<string>, setting = ''): string[] {
  if (Array.isArray(settings)) return [...new Set(settings.flatMap((v) => connectionsUsed(v, known, setting)))];
  if (settings && typeof settings === 'object') return [...new Set(Object.entries(settings).flatMap(([k, v]) => connectionsUsed(v, known, k)))];
  return typeof settings === 'string' && known.has(settings) && setting.includes('resource') && !setting.includes('server_resource') ? [settings] : [];
}

/** What holds the settings of something on a tag: a connection, an agent's tool, or a knowledge base or graph. */
export const definedBy = (components: ComponentInstance[], name: string): ComponentInstance | undefined =>
  components.find((c) => (c.attributes?.resource_key === name && /resource|io.?manager|server/i.test(c.component_type)) || c.attributes?.mcp_server_resource_key === name)
  ?? components.find((c) => c.attributes?.asset_name === name);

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

  for (const box of boxes) {
    if (!box.resources?.length) continue;
    out.hasConnections = true;
    if (showConnections) box.resources.forEach((name) => use(box, name, 'connection'));
  }

  const chains = new Map<string, string[]>();
  const through = (name: string, box: MapBox) => {
    if (!showConnections) return [];
    if (box.reaches?.[name]) return box.reaches[name];
    if (!chains.has(name)) chains.set(name, usedThrough(components, name, known));
    return chains.get(name)!;
  };
  for (const [box, uses] of under) {
    const bottom = box.y + box.height;
    const others = boxes.filter((b) => b !== box);
    const below = Math.min(...others.filter((b) => b.y >= bottom && b.x < box.x + box.width && b.x + b.width > box.x).map((b) => b.y - bottom));
    const drop = Math.max(4, Math.min(DROP, below - TAG - 6));
    // Steps on either side may have a row of their own, so each gets half of what's between them.
    const beside = Math.min(...others.filter((b) => b.y < bottom + drop + TAG && b.y + b.height + drop + TAG > bottom)
      .map((b) => Math.max(b.x - (box.x + box.width), box.x - (b.x + b.width))).filter((gap) => gap >= 0));
    const room = box.width + 2 * Math.max(0, Math.min(SIDE, beside / 2 - 4));
    const all = uses.map((u): Omit<Use, 'x'> => {
      const label = [u.name, ...through(u.name, box)].join(' › ');
      return { names: [u.name], kind: u.kind, through: through(u.name, box), label, width: Math.min(room, tagWidth(label)) };
    });
    // What doesn't fit shares one last tag.
    const showing = (count: number) => {
      const left = all.slice(count);
      const says = count ? `${left.length} more` : `${left.length} ${left.every((u) => u.kind === 'tool') ? 'tools' : 'resources'}`;
      return !left.length ? all : [...all.slice(0, count), {
        rest: left.map((u) => u.label), names: left.flatMap((u) => u.names), kind: left[0].kind, through: [...new Set(left.flatMap((u) => u.through))], label: says, width: tagWidth(says),
      }];
    };
    const widthOf = (tags: { width: number }[]) => tags.reduce((sum, u) => sum + u.width + GAP, -GAP);
    // Rather than hide just one name, shorten the longest.
    const over = widthOf(all) - room;
    const longest = all.reduce((a, b) => (b.width > a.width ? b : a));
    if (over > 0 && longest.width - over >= SHORT && widthOf(showing(all.length - 1)) <= room) longest.width -= over;
    let count = all.length;
    while (count > 0 && widthOf(showing(count)) > room) count -= 1;
    let x = 0;
    const row = showing(count).map((u): Use => { const at = x; x += u.width + GAP; return { ...u, x: at }; });
    const width = widthOf(row);
    out.lists.push({ id: `uses:${box.id}`, on: box.id, uses: row, x: box.x + (box.width - width) / 2, y: bottom, width, height: drop + TAG, from: width / 2 });
  }
  return out;
}

/** What arranging the map needs: what belongs left of an agent although it isn't a dependency, and the room rows of tags take under a step and between columns. */
export function usesForLayout(components: ComponentInstance[], steps: (Pick<MapBox, 'id' | 'assetKey' | 'componentId' | 'resources' | 'reaches'> & { width?: number })[], showConnections: boolean) {
  const boxes = steps.map((s, i) => ({ ...s, x: i * 2000, y: 0, width: s.width || 200, height: 100 }));
  const { lines, lists } = mapUses(components, boxes, showConnections);
  const widthOf = new Map(boxes.map((b) => [b.id, b.width]));
  return {
    edges: lines.map((l) => ({ source: l.from, target: l.to })),
    room: { below: lists.length ? DROP + TAG : 0, between: Math.max(0, ...lists.map((l) => l.width - widthOf.get(l.on)! + 24)) },
  };
}
