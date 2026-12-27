/** A step that was just saved, on the map before the project has been read again (which loads all of it: ~10 s). */
import type { ComponentInstance, GraphEdge, GraphNode, Project } from '@/types';

let toShow: string | null = null;
/** The map makes room for a new step, which can be outside what you see: it is brought into view the next time the map is drawn. */
export const showOnMap = (step: string) => { toShow = step; };
export const takeToShow = () => { const step = toShow; toShow = null; return step; };

const READS = ['upstream_asset_key', 'upstream_asset_keys', 'left_asset_key', 'right_asset_key'];
const words = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map((x) => String(x).trim()).filter(Boolean);

/**
 * The project with the new step's box and lines on it. The box is replaced by what the project's code says once it is read.
 * Null when its settings alone don't say what it makes: several things, a trigger or a connection, or a name from a template.
 */
export function withNewStep(project: Pick<Project, 'graph'>, step: ComponentInstance, makesOne: boolean): Project['graph'] | null {
  const settings = (step.attributes ?? {}) as Record<string, any>;
  const key = settings.asset_name;
  if (!makesOne || step.is_asset_factory || project.graph.lazy || typeof key !== 'string' || !/^\w+$/.test(key)) return null;
  const idOf = new Map(project.graph.nodes.filter((n) => n.node_kind === 'asset').map((n) => [String(n.data?.asset_key || n.id), n.id]));
  // The name is taken: reading the project says so.
  if (idOf.has(key) || project.graph.nodes.some((n) => n.id === key)) return null;
  const node = {
    id: key,
    type: 'asset',
    node_kind: 'asset',
    position: { x: 0, y: 0 },
    data: {
      label: key, asset_key: key, name: key, provisional: true,
      description: settings.description || step.description || '',
      group_name: settings.group_name || 'default',
      owners: [], kinds: [], tags: [], checks: [], deps: [], is_executable: true,
      component_id: step.id, component_type: step.component_type, component_attributes: settings,
    },
  } as unknown as GraphNode;
  const reads = [...new Set(READS.flatMap((f) => words(settings[f])))].filter((k) => idOf.has(k));
  const line = (source: string, target: string) => ({ id: `${source}_to_${target}`, source, target }) as GraphEdge;
  const edges = reads.map((k) => line(idOf.get(k)!, key));
  return { ...project.graph, nodes: [...project.graph.nodes, node], edges: [...project.graph.edges, ...edges] };
}
