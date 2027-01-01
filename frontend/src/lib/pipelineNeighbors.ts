/** What a pipeline gets its data from and hands it to, for the steps editor: a flow moved from another tool is often several
 *  pipelines, some of them run by the database. */
import type { Project } from '@/types';
import { isPipelineComponentType, stepOfAsset } from './recipeEditor';
import { stepTitle } from './stepTitle';

export type RunsIn = 'database' | 'python';
export interface Neighbor {
  key: string;
  title: string;
  /** The tables that pass between the two. */
  assets: string[];
  /** Where it runs, when it is a pipeline the editor knows. */
  runsIn?: RunsIn;
  /** The pipeline to open, when the editor can. */
  open?: { componentId: string; step?: number };
}

export const runsIn = (componentType: string | null | undefined): RunsIn | undefined =>
  !isPipelineComponentType(componentType) ? undefined : /WarehousePipelineComponent$/.test(componentType!) ? 'database' : 'python';

export function neighbors(project: Pick<Project, 'graph' | 'components'> | null | undefined, componentId: string): { from: Neighbor[]; to: Neighbor[] } {
  const nodes = new Map((project?.graph?.nodes ?? []).map((n) => [n.id, n]));
  const made = (id: string) => nodes.get(id)?.data.component_id as string | undefined;
  const from = new Map<string, Neighbor>(), to = new Map<string, Neighbor>();
  for (const edge of project?.graph?.edges ?? []) {
    const comesIn = made(edge.target) === componentId;
    if (comesIn === (made(edge.source) === componentId)) continue;
    const other = nodes.get(comesIn ? edge.source : edge.target);
    if (!other) continue;
    const all = comesIn ? from : to, asset = String(other.data.asset_key ?? other.id);
    const comp = project!.components?.find((c) => c.id === made(other.id)), where = runsIn(comp?.component_type);
    const key = where ? comp!.id : asset;
    const passes = comesIn ? asset : String(nodes.get(edge.source)!.data.asset_key ?? edge.source);
    const known = all.get(key);
    if (known) { if (!known.assets.includes(passes)) known.assets.push(passes); continue; }
    all.set(key, {
      key, title: stepTitle(key), assets: [passes], runsIn: where,
      open: where ? { componentId: comp!.id, step: comesIn ? undefined : stepOfAsset(asset, comp!.attributes) } : undefined,
    });
  }
  return { from: [...from.values()], to: [...to.values()] };
}

/** The table a step has no rows from because the pipeline that makes it hasn't run. */
export function notMadeYet(error: string | null, from: Neighbor[]): string | undefined {
  const toRun = /^Run (\S+) to see its rows/.exec(error ?? '')?.[1];
  if (toRun) return toRun;
  if (!error || !/no such table|does ?n[o']t exist|not found|invalid object name|cannot be found/i.test(error)) return undefined;
  const words = new Set(error.toLowerCase().split(/[^\w]+/));
  return from.flatMap((n) => n.assets).find((a) => words.has(a.split('/').pop()!.toLowerCase()));
}
