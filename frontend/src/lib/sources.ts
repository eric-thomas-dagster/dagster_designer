/** What brings data in. The library says which of its parts do. A part it doesn't know goes by its name. */
import type { ComponentInstance } from '@/types';
import { extractComponentId } from './componentId';

const BY_NAME = [
  /synthetic_data_generator/i, /ingest/i, /_reader\b/i, /file_reader/i, /csv_file/i, /parquet_file/i, /json_file/i, /_from_sql/i, /database_query/i,
  /_query_reader/i, /rest_api/i, /webhook_/i, /\bs3_?(reader|source|table|extract)/i,
  /salesforce|hubspot|servicenow|workday|adobe|google_analytics|shopify|stripe|zendesk|jira|slack|marketo|mailchimp/i,
];
const SYNCS = new Set(['airbyte_assets', 'fivetran_assets', 'dlt_pipeline_assets', 'aws_dms', 'google_datastream']);

export type Categories = Map<string, string>;
export const categoriesOf = (components?: { id: string; category?: string }[]): Categories => new Map((components ?? []).map((c) => [c.id, c.category ?? '']));

/** `fed`: it starts from another step here, so a part that reads a table reads one this project made. */
export function bringsDataIn(type: string, categories?: Categories, fed = false): boolean {
  const id = extractComponentId(type);
  const category = categories?.get(id);
  if (category === undefined) return BY_NAME.some((rx) => rx.test(type) || rx.test(type.replace(/([a-z0-9])([A-Z])/g, '$1_$2')));
  if (/ingest/.test(id) && !['resource', 'sensor', 'jobs', 'check'].includes(category)) return true;
  return category === 'ingestion' || SYNCS.has(id) || (category === 'source' && !fed);
}

/** Whether one of the project's own steps comes before this one. */
export function isFed(c: ComponentInstance, graph: { nodes: any[]; edges: any[] }): boolean {
  const deps = c.attributes?.deps;
  if (Array.isArray(deps) && deps.length) return true;
  const own = new Set(graph.nodes.filter((n) => n.source_component === c.id || n.id === c.id).map((n) => n.id));
  return graph.edges.some((e) => own.has(e.target) && !own.has(e.source));
}
