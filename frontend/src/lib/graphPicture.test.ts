import { describe, it, expect } from 'vitest';
import { drawsAGraph, fitPlaces, kindColors, namesThatFit, OTHER_COLOR, pictureFrom, placeNodes } from './graphPicture';

const built = (graph: unknown, extra: Array<{ label: string; value: unknown }> = []) => [{ label: 'graph_preview', value: graph }, ...extra];
const node = (id: string, type: string | null = 'PERSON') => ({ id, name: id, type, mentions: 1 });

describe('the picture of a knowledge graph', () => {
  it('is only for graph steps', () => {
    expect(drawsAGraph('dagster_community_components.KnowledgeGraphBuilderComponent')).toBe(true);
    expect(drawsAGraph('dagster_community_components.ContextEngineeringPipelineComponent')).toBe(false);
    expect(drawsAGraph(undefined)).toBe(false);
  });

  it('reads what a build recorded, as text or as data', () => {
    const graph = { nodes: [node('Ada'), node('Bob'), node('Acme', 'COMPANY')], edges: [{ source: 'Bob', target: 'Acme', relation: 'WORKS_AT', weight: 1 }, { source: 'Bob', target: 'Acme', relation: 'works at', weight: 2 }, { source: 'Bob', target: 'Gone', relation: 'x' }] };
    const totals = [{ label: 'node_count', value: 90 }, { label: 'edge_count', value: 200 }];
    const p = pictureFrom(built(JSON.stringify(graph), totals))!;
    expect(p.links).toEqual([{ source: 'Bob', target: 'Acme', relation: 'works at', weight: 3 }]);
    expect(p.nodes.map((n) => [n.id, n.links])).toEqual([['Acme', 1], ['Bob', 1], ['Ada', 0]]);
    expect([p.totalNodes, p.totalLinks]).toEqual([90, 200]);
    expect(pictureFrom(built(graph))!.totalNodes).toBe(3);
  });

  it('has nothing to draw before a build, or from something else', () => {
    for (const m of [undefined, [], built('{broken'), built(null)]) expect(pictureFrom(m)).toBeNull();
  });

  it('gives a colour to the three most common kinds only', () => {
    const nodes = ['A', 'A', 'B', 'B', 'C', 'C', 'D', null].map((t, i) => ({ ...node(String(i), t), links: 0 }));
    const colors = kindColors(nodes);
    expect([...colors.keys()]).toEqual(['A', 'B', 'C']);
    expect([...colors.values()]).not.toContain(OTHER_COLOR);
  });

  it('places every entity inside the drawing, apart, and the same way each time', () => {
    const nodes = Array.from({ length: 60 }, (_, i) => ({ ...node(`n${i}`), links: 1 }));
    const links = nodes.slice(1).map((n, i) => ({ source: n.id, target: `n${i % 7}`, relation: 'r', weight: 1 }));
    const places = placeNodes(nodes, links);
    const all = [...places.values()];
    expect(all).toHaveLength(60);
    expect(all.every((p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1)).toBe(true);
    const closest = Math.min(...all.flatMap((a, i) => all.slice(i + 1).map((b) => Math.hypot(a.x - b.x, a.y - b.y))));
    expect(closest).toBeGreaterThan(0.01);
    expect(placeNodes(nodes, links)).toEqual(places);
    expect(placeNodes([], []).size).toBe(0);
    expect(placeNodes(nodes.slice(0, 1), [{ source: 'n0', target: 'n0', relation: 'r', weight: 1 }]).get('n0')).toEqual({ x: 0.5, y: 0.5 });
  });

  it('keeps dots apart in a short, wide panel', () => {
    const nodes = Array.from({ length: 32 }, (_, i) => ({ ...node(`n${i}`), links: 1 }));
    const links = nodes.filter((_, i) => i % 2 === 0).map((n, i) => ({ source: n.id, target: `n${i * 2 + 1}`, relation: 'r', weight: 1 }));
    const all = [...fitPlaces(placeNodes(nodes, links), 430, 190).values()];
    expect(Math.min(...all.flatMap((a, i) => all.slice(i + 1).map((b) => Math.hypot(a.x - b.x, a.y - b.y))))).toBeGreaterThan(18);
    expect(all.every((p) => p.x >= 50 && p.x <= 380 && p.y >= 18 && p.y <= 160)).toBe(true);
    expect(fitPlaces(placeNodes(nodes, links), 0, 0).size).toBe(32);
  });

  it('leaves out names that would cover another', () => {
    expect([...namesThatFit([{ id: 'a', x: 50, y: 10, width: 40 }, { id: 'b', x: 60, y: 14, width: 40 }, { id: 'c', x: 60, y: 40, width: 40 }])]).toEqual(['a', 'c']);
  });
});
