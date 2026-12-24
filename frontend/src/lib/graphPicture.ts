/** The picture of a built knowledge graph: what the last build recorded, and where each entity is drawn. */
import { extractComponentId } from './componentId';

export interface PictureNode { id: string; name: string; type: string | null; mentions: number; links: number }
export interface PictureLink { source: string; target: string; relation: string; weight: number }
export interface GraphPicture {
  nodes: PictureNode[];
  links: PictureLink[];
  /** Everything in the graph; the picture holds the best connected part of it. */
  totalNodes: number;
  totalLinks: number;
}

export const drawsAGraph = (componentType?: string | null) => !!componentType && extractComponentId(componentType) === 'knowledge_graph_builder';

type Entry = { label: string; value: unknown };

/** Reads what a build recorded about its graph, or null when it recorded none. */
export function pictureFrom(metadata?: Entry[] | null): GraphPicture | null {
  const value = (label: string) => metadata?.find((m) => m.label === label)?.value;
  let raw: any = value('graph_preview');
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!Array.isArray(raw?.nodes)) return null;
  const ids = new Set<string>(raw.nodes.map((n: any) => String(n.id)));
  // The same link found in several passages is one line.
  const links = new Map<string, PictureLink>();
  for (const e of raw.edges ?? []) {
    const link = { source: String(e.source), target: String(e.target), relation: String(e.relation ?? '').replace(/_/g, ' ').toLowerCase(), weight: Number(e.weight) || 1 };
    if (!ids.has(link.source) || !ids.has(link.target)) continue;
    const key = JSON.stringify([link.source, link.relation, link.target]);
    const same = links.get(key);
    if (same) same.weight += link.weight;
    else links.set(key, link);
  }
  const all = [...links.values()];
  const count = new Map<string, number>();
  for (const l of all) for (const id of new Set([l.source, l.target])) count.set(id, (count.get(id) ?? 0) + 1);
  const nodes: PictureNode[] = raw.nodes.map((n: any) => ({
    id: String(n.id), name: String(n.name ?? n.id), type: n.type ? String(n.type) : null, mentions: Number(n.mentions) || 0, links: count.get(String(n.id)) ?? 0,
  }));
  nodes.sort((a, b) => b.links - a.links || b.mentions - a.mentions || a.name.localeCompare(b.name));
  return { nodes, links: all, totalNodes: Number(value('node_count')) || nodes.length, totalLinks: Number(value('edge_count')) || all.length };
}

export const typeLabel = (type: string) => type.charAt(0).toUpperCase() + type.slice(1).toLowerCase().replace(/_/g, ' ');

const COLORS = ['#257de0', '#f47230', '#00b894'];
export const OTHER_COLOR = '#9c9c9c';

/** A colour for each of the three most common kinds; more than three can't be told apart by everyone, so the rest are grey. */
export function kindColors(nodes: PictureNode[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const n of nodes) if (n.type) count.set(n.type, (count.get(n.type) ?? 0) + 1);
  const kinds = [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, COLORS.length);
  return new Map(kinds.map(([kind], i) => [kind, COLORS[i]]));
}

export type Place = { x: number; y: number };

/**
 * Where each entity goes, as fractions of the drawing: linked ones pull together, all push apart.
 * The same graph always gives the same picture.
 */
export function placeNodes(nodes: PictureNode[], links: PictureLink[]): Map<string, Place> {
  const n = nodes.length;
  if (n === 0) return new Map();
  if (n === 1) return new Map([[nodes[0].id, { x: 0.5, y: 0.5 }]]);
  const index = new Map(nodes.map((node, i) => [node.id, i]));
  // Start on a spiral, best connected in the middle.
  const at = nodes.map((_, i) => ({ x: Math.sqrt(i / n) * Math.cos(i * 2.399963), y: Math.sqrt(i / n) * Math.sin(i * 2.399963) }));
  const pairs = links.map((l) => [index.get(l.source)!, index.get(l.target)!]).filter(([a, b]) => a !== b);
  const k = 1.6 / Math.sqrt(n);
  const steps = 300;
  for (let step = 0; step < steps; step++) {
    const move = at.map((p) => ({ x: -p.x * k * 0.8, y: -p.y * k * 0.8 }));
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = at[i].x - at[j].x;
        const dy = at[i].y - at[j].y;
        const d2 = Math.max(dx * dx + dy * dy, 1e-6);
        const push = (k * k) / d2;
        move[i].x += dx * push; move[i].y += dy * push;
        move[j].x -= dx * push; move[j].y -= dy * push;
      }
    }
    for (const [a, b] of pairs) {
      const dx = at[a].x - at[b].x;
      const dy = at[a].y - at[b].y;
      const pull = Math.hypot(dx, dy) / k;
      move[a].x -= dx * pull; move[a].y -= dy * pull;
      move[b].x += dx * pull; move[b].y += dy * pull;
    }
    const most = 0.12 * (1 - step / steps) + 0.001;
    for (let i = 0; i < n; i++) {
      const d = Math.hypot(move[i].x, move[i].y) || 1;
      at[i].x += (move[i].x / d) * Math.min(d, most);
      at[i].y += (move[i].y / d) * Math.min(d, most);
    }
  }
  const range = (v: number[]) => { const lo = Math.min(...v); return { lo, size: Math.max(...v) - lo || 1 }; };
  const xs = range(at.map((p) => p.x));
  const ys = range(at.map((p) => p.y));
  return new Map(nodes.map((node, i) => [node.id, { x: (at[i].x - xs.lo) / xs.size, y: (at[i].y - ys.lo) / ys.size }]));
}

/** The places in pixels, moved apart until dots don't touch (or there's no room left), and kept inside the drawing. */
export function fitPlaces(places: Map<string, Place>, width: number, height: number, most = 44): Map<string, Place> {
  const side = 50, top = 18, bottom = 30;
  const w = Math.max(width - side * 2, 0), h = Math.max(height - top - bottom, 0);
  const at = [...places].map(([id, p]) => ({ id, x: side + p.x * w, y: top + p.y * h }));
  const gap = Math.min(most, 0.75 * Math.sqrt((w * h) / Math.max(at.length, 1)));
  for (let pass = 0; pass < 60; pass++) {
    let moved = false;
    for (let i = 0; i < at.length; i++) {
      for (let j = i + 1; j < at.length; j++) {
        const dx = at[j].x - at[i].x, dy = at[j].y - at[i].y;
        const d = Math.hypot(dx, dy);
        if (d >= gap - 0.5) continue;
        moved = true;
        const ux = d ? dx / d : 1, uy = d ? dy / d : 0, by = (gap - d) / 2;
        at[i].x -= ux * by; at[i].y -= uy * by;
        at[j].x += ux * by; at[j].y += uy * by;
      }
    }
    for (const p of at) {
      p.x = Math.min(Math.max(p.x, side), side + w);
      p.y = Math.min(Math.max(p.y, top), top + h);
    }
    if (!moved) break;
  }
  return new Map(at.map((p) => [p.id, { x: p.x, y: p.y }]));
}

/** The names that fit without covering one another, best connected first. Boxes are centred on x with their top at y. */
export function namesThatFit(boxes: Array<{ id: string; x: number; y: number; width: number }>, height = 13): Set<string> {
  const kept: typeof boxes = [];
  for (const b of boxes) {
    if (kept.every((k) => Math.abs(k.x - b.x) > (k.width + b.width) / 2 + 4 || Math.abs(k.y - b.y) > height)) kept.push(b);
  }
  return new Set(kept.map((b) => b.id));
}
