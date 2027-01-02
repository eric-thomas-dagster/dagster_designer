import type { GraphNode } from '@/types';

const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The steps of a live deployment that send data out. Dagster+ doesn't say which those are, so: it speaks to a tool the library can send to,
 *  it takes data in, and nothing here reads what it makes. `ids` are the library's components that send data out, such as `hubspot_object_upsert`. */
export function liveSends(nodes: GraphNode[], ids: string[]): Array<{ key: string; tool: string }> {
  const tools = ids.map(flat);
  const read = new Set(nodes.flatMap((n) => (n.data.deps as string[] | undefined) ?? []));
  return nodes.flatMap((n) => {
    const key = n.data.asset_key as string | undefined, deps = n.data.deps as string[] | undefined;
    if (n.node_kind !== 'asset' || !key || !deps?.length || read.has(key)) return [];
    const tool = ((n.data.kinds as string[] | undefined) ?? []).find((k) => flat(k).length > 2 && tools.some((t) => t.startsWith(flat(k))));
    return tool ? [{ key, tool }] : [];
  });
}
