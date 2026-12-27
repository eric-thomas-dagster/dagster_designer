/** What a component is for, in the words of someone who doesn't know Dagster's. */
export interface Pickable { id?: string; name: string; summary?: string | null; description?: string | null; category?: string; tags?: string[]; own?: boolean; produces?: string[] | null }

const GROUPS: { title: string; categories: string[] }[] = [
  { title: 'Bring in data', categories: ['ingestion', 'source', 'external'] },
  { title: 'Clean and reshape', categories: ['transformation'] },
  { title: 'AI and agents', categories: ['ai'] },
  { title: 'Analyze', categories: ['analytics'] },
  { title: 'Check data', categories: ['check'] },
  { title: 'Send data out', categories: ['sink', 'reverse_etl'] },
  { title: 'Run and react', categories: ['jobs', 'sensor', 'schedule', 'observation'] },
  { title: 'Connections and storage', categories: ['resource', 'io_manager'] },
];
export const OWN = 'Made by your team';
const OTHER = 'More';

export const groupOf = (c: Pickable): string => (c.own ? OWN : GROUPS.find((g) => g.categories.includes(c.category ?? ''))?.title ?? OTHER);

const NOT_STEPS: Record<string, 'connections' | 'triggers'> = {
  resource: 'connections', io_manager: 'connections', jobs: 'triggers', sensor: 'triggers', schedule: 'triggers', observation: 'triggers',
};

/** Where something is set up when it isn't on the map: the map is for steps that make data, and the checks on them. */
export function setUpOn(c: Pickable): 'map' | 'connections' | 'triggers' | 'code' {
  if (c.own) return 'map';
  // Designer's own, which have no category to go by.
  if (['job', 'schedule', 'sensor'].includes(c.id ?? '')) return 'triggers';
  if (NOT_STEPS[c.category ?? '']) return NOT_STEPS[c.category ?? ''];
  // Wraps a function in your own code, so there is nothing to add.
  if (c.category === 'decorator') return 'code';
  const makes = c.produces ?? [];
  if (!makes.length || makes.some((p) => /asset|other/.test(p))) return 'map';
  return makes.includes('resource') ? 'connections' : 'triggers';
}

/** The list it belongs in on its own page. Agent tools, for one, are filed under AI but are set up like any connection. */
export function shelf(c: Pickable): string {
  const own = c.category ?? '';
  const place = setUpOn(c);
  if (NOT_STEPS[own] || place === 'map' || place === 'code') return own;
  return place === 'connections' ? 'resource' : c.produces?.includes('job') ? 'jobs' : 'sensor';
}

/** What a search looks in besides the name. The id keeps the usual technical words ("upsert", "io manager") findable. */
export const searchText = (c: Pickable) => `${c.summary ?? ''} ${c.description ?? ''} ${(c.tags ?? []).join(' ')} ${(c.id ?? '').replace(/_/g, ' ')}`.toLowerCase();

/** "Salesforce Data" -> "Salesforce", "Load New SFTP Files" -> "SFTP". */
export const sourceWord = (name: string) => name.replace(/^Load New (.+) Files$/, '$1').replace(/\s+(Ingestion|Data)$/i, '').trim();

const DOES = /^(Add|Alert|Append|Apply|Archive|Ask|Assign|Back Up|Call|Clean Up|Clear|Compare|Convert|Copy|Create|Delete|Deploy|Download|Extract|Find|Forecast|Generate|Get|Join|Keep|List|Load|Make|Pause|Pick|Predict|Publish|Query|Read|Refresh|Refund|Reload|Repeat|Restart|Run|Save|Score|Search|Select|Send|Set|Show|Start|Stop|Summarize|Track|Transfer|Transform|Update|Upload|Wait|When|Write) /;

/** The heading of a new one's form: "Add HubSpot Data", but just "Update HubSpot Records". */
export const addTitle = (name: string) => (DOES.test(name) ? name : `Add ${name}`);

/** The groups that have something in them, in the order people work. */
export function groupsOf(all: Pickable[]): { title: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const c of all) counts.set(groupOf(c), (counts.get(groupOf(c)) ?? 0) + 1);
  return [OWN, ...GROUPS.map((g) => g.title), OTHER].filter((t) => counts.has(t)).map((title) => ({ title, count: counts.get(title)! }));
}

/** "hooli.components.CronScheduleComponent" → "Cron Schedule". Names with spaces were written for people already. */
export function plainName(name: string): string {
  if (/\s/.test(name)) return name;
  const last = name.slice(name.lastIndexOf('.') + 1);
  return last.replace(/Component$/, '').replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim() || last;
}

/** The first sentence, without code marks or the technical name some start with ("SyntheticPdfGeneratorComponent — generate…"). */
export function plainDescription(text?: string | null): string {
  const flat = (text ?? '').replace(/[`*]/g, '').replace(/\s+/g, ' ').replace(/^\s*\w+Component\s*[—–:-]\s*/, '').trim();
  const first = flat.match(/^.{20,}?[.!?](?=\s|$)/)?.[0] ?? flat;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

/** The line under a component's name: its short summary, which the library writes for people. */
export function cardText(card?: { summary?: string | null; description?: string | null } | null): string {
  return card?.summary || plainDescription(card?.description);
}

/** What most people need, by our own judgment: there are 1,600 more, and those come up in a search or under "Show all".
 *  The first ones of each kind are the ones shown before a kind is picked. */
const COMMON = `
  dataframe_from_csv google_sheets_ingestion database_query dataframe_from_excel salesforce_ingestion hubspot_ingestion shopify_ingestion stripe_ingestion
  google_analytics_ingestion google_drive_ingestion sharepoint_ingestion s3_ingestion rest_api_ingestion database_replication synthetic_data_generator

  dataframe_transformer dataframe_join summarize filter unique_dedup select_columns formula sql_transform dataframe_union pivot data_cleansing
  type_coercer datetime_parser warehouse_pipeline

  agentic_pipeline litellm_agent text_classifier document_summarizer litellm_inference_asset sentiment_analyzer entity_extractor invoice_extractor
  document_text_extractor context_engineering_pipeline knowledge_graph_builder vector_store_query pii_redactor human_approval_gate

  anomaly_detection ts_forecast cohort_analysis rfm_segmentation churn_prediction ab_test_analysis funnel_analysis customer_segmentation lead_scoring geocoder

  enhanced_data_quality_checks freshness_check sql_check pandera_asset_check great_expectations_check llm_confidence_gate

  dataframe_to_csv slack_message_send dataframe_to_snowflake dataframe_to_excel dataframe_to_table dataframe_to_bigquery dataframe_to_databricks dataframe_to_s3
  msteams_message_send smtp_send_asset google_sheets_row_upsert salesforce_record_upsert hubspot_object_upsert html_dashboard static_site

  failure_alert_sensor s3_monitor filesystem_monitor email_inbox_sensor slack_agent_request_sensor teams_agent_request_sensor slack_notification
  webhook_inbox_sensor kafka_monitor dbt_cloud_trigger_job fivetran_sync_trigger_job sql_command_job

  litellm_resource slack_resource snowflake_resource postgres_resource bigquery_resource databricks_resource duckdb_resource aws_s3_resource github_resource
  msteams_resource smtp_resource mcp_server_resource neo4j_resource snowflake_io_manager duckdb_io_manager

  cron_schedule interval_schedule python_asset sql_asset asset_job shell_command_asset dbt_command_asset http_file_download_asset
`.trim().split(/\s+/);
const PLACE = new Map(COMMON.map((id, i) => [id, i]));

export const isCommon = (c: Pickable) => !!c.own || PLACE.has(c.id ?? '');

/** The team's own first, then the common ones, then the rest as they came. */
export function commonFirst<T extends Pickable>(all: T[]): T[] {
  const place = (c: T) => (c.own ? -1 : PLACE.get(c.id ?? '') ?? PLACE.size);
  return all.map((c) => ({ c, at: place(c) })).sort((a, b) => a.at - b.at).map((x) => x.c);
}

/** Everything that has all the words, best first: words in the name count more than words in the description. */
export function findComponents<T extends Pickable>(all: T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return commonFirst(all);
  const scored: { c: T; score: number }[] = [];
  for (const c of all) {
    const name = c.name.toLowerCase();
    const rest = searchText(c);
    if (!words.every((w) => name.includes(w) || rest.includes(w))) continue;
    scored.push({ c, score: words.reduce((s, w) => s + (name.startsWith(w) ? 4 : name.split(/\s+/).includes(w) ? 3 : name.includes(w) ? 2 : 0), PLACE.has(c.id ?? '') ? 1 : 0) });
  }
  return scored.sort((a, b) => b.score - a.score || a.c.name.length - b.c.name.length).map((s) => s.c);
}
