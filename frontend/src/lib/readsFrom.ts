/** An agent on a schedule that reads a table of this project: the table has to be made new first, and their days have to match. */
import type { Project } from '@/types';

type Settings = Record<string, any>;
const DAYS = ['partition_start', 'partition_timezone', 'partition_end_offset'];

const nodesOf = (project: Pick<Project, 'graph'>) => new Map((project.graph?.nodes ?? []).filter((n) => n.data?.asset_key).map((n) => [String(n.data.asset_key), n]));
const readBy = (settings: Settings): string[] => (settings.source?.kind === 'upstream_asset' ? [settings.source.upstream_asset_keys ?? settings.source.upstream_asset_key].flat().filter(Boolean) : []);

/** What its schedule makes first: the tables it reads and what those are made from, except what another schedule already makes. */
export function madeFirst(project: Pick<Project, 'graph' | 'components'>, settings: Settings): string[] {
  const nodes = nodesOf(project), byId = new Map([...nodes].map(([key, n]) => [n.id, key]));
  const already = new Set((project.components ?? []).filter((c) => /schedule/i.test(c.component_type)).flatMap((c) => [c.attributes?.asset_keys ?? []].flat()));
  const found: string[] = [];
  const visit = (key: string) => {
    const node = nodes.get(key), data = node?.data as Settings | undefined;
    if (!node || found.includes(key) || already.has(key) || data?.is_external || data?.is_materializable === false) return;
    found.push(key);
    (project.graph?.edges ?? []).filter((e) => e.target === node.id).forEach((e) => { const from = byId.get(e.source); if (from) visit(from); });
  };
  readBy(settings).forEach(visit);
  return found;
}

/** One that keeps each day apart takes the days of the table it reads, so a day of one is the same day of the other. */
export function daysOfSource(project: Pick<Project, 'graph'>, settings: Settings): Settings {
  if (settings.partition_type !== 'daily') return {};
  const nodes = nodesOf(project);
  const from = readBy(settings).map((key) => nodes.get(key)?.data.component_attributes).find((a) => a?.partition_type === 'daily' && a.partition_start);
  return from ? Object.fromEntries(DAYS.map((k) => [k, from[k]])) : {};
}
