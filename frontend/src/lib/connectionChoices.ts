// Which of a project's connections a setting can use. The library says so on the setting itself (`x-dagster-resource-type`).
import { connectionName, type ConnectionType } from './connectionTypes';
import type { ProjectResource } from './ingestionWizardFlow';

type Field = Record<string, unknown> | undefined;

/** Whether a setting names one of the project's connections. */
export function picksConnection(name: string, field?: Field): boolean {
  if (field?.['ui:widget'] === 'resource-picker') return true;
  if (field?.['ui:widget'] === 'text') return false; // this component's own name, not a connection it uses
  return /(^|_)resource_(key|name)$/.test(name);
}

/** The connection classes a setting takes: undefined when it doesn't say, [] when no ready-made one fits. */
export function wantedTypes(field: Field): string[] | undefined {
  const t = field?.['x-dagster-resource-type'];
  return Array.isArray(t) ? t.map(String) : undefined;
}

/** The service a general login (`service_login_resource`) must be for, when the setting takes one. */
export function wantedService(field: Field): string | undefined {
  const s = field?.['x-dagster-resource-service'];
  return typeof s === 'string' ? s : undefined;
}

/** What a general login in the project is for. */
export const serviceOf = (attributes?: Record<string, unknown>) => (typeof attributes?.service === 'string' ? attributes.service : undefined);

/** "dagster_community_components.SFTPResourceComponent" is an "SFTPResource", and not an "FTPResource". */
export function isOfType(componentType: string, wanted: string): boolean {
  const cls = componentType.slice(componentType.lastIndexOf('.') + 1).replace(/Component$/i, '');
  return cls.toLowerCase() === wanted.toLowerCase();
}

/** A list that takes several accounts of one service, such as Google calendars. */
export function severalOf(field: any): { service: string; changes: boolean } | null {
  const items = field?.items, service = wantedService(items);
  return service && wantedTypes(items) ? { service, changes: items['x-dagster-resource-access'] === 'change' } : null;
}

export const fits = (r: { type: string; service?: string }, wanted: string[], service?: string) =>
  wanted.some((w) => isOfType(r.type, w)) && (!service || r.service === service);

/** What a step that reads a table can connect through, for settings that only say "a warehouse". */
export const DATABASES = [
  'BigQueryResource', 'ClickHouseResource', 'DatabricksSqlResource', 'Db2Resource', 'DorisResource', 'DuckDBResource', 'MssqlResource',
  'MySQLResource', 'OracleResource', 'PostgresResource', 'PrestoResource', 'RedshiftResource', 'SnowflakeResource', 'StarRocksResource',
  'StarburstResource', 'TeradataResource', 'TimescaleDBResource', 'TrinoResource',
];

const letters = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
/** The same for a connection that is live, which only says what it is for: "Slack" fits a SlackResource. */
export function liveFits(c: { service: string }, wanted: string[] | undefined, service?: string): boolean {
  const is = letters(c.service);
  return !!is && (service ? is === letters(service) : !wanted || wanted.some((w) => letters(w).replace(/resource$/, '').startsWith(is)));
}

/** Every named connection in the project. Steps that only use one have a `resource_key` too, and aren't listed. */
export function connectionsIn(
  components: Array<{ component_type?: string; attributes?: Record<string, unknown> }>, wanted?: string[],
): ProjectResource[] {
  const out = new Map<string, ProjectResource>();
  for (const c of components) {
    const type = c.component_type ?? '';
    const key = c.attributes?.resource_key;
    if (typeof key !== 'string' || !key || out.has(key)) continue;
    const cls = type.slice(type.lastIndexOf('.') + 1);
    if (/resource|io.?manager/i.test(cls) || (wanted && fits({ type }, wanted))) out.set(key, { key, type, service: serviceOf(c.attributes) });
  }
  return [...out.values()];
}

/** The library's entries for the wanted classes, i.e. what "set up a new one" should offer. */
export function typesToSetUp(catalog: Array<ConnectionType & { component_type?: string }>, wanted: string[] | undefined) {
  return wanted ? catalog.filter((c) => c.component_type && fits({ type: c.component_type }, wanted)) : catalog;
}

/** Shown under the setting, in place of the library's own text about resource keys. */
export const CONNECTION_HELP = 'Set it up once and reuse it, or fill in the login just for this step.';

/** What a connection is for, in steps that take more than one: the start of the setting's name says so. */
const ROLES: Record<string, string> = {
  llm: 'AI connection', embedding: 'Embedding connection', rerank: 'Reranking connection', vector_store: 'Vector store connection',
  graph: 'Graph database connection', bucket: 'Cloud storage connection', source: 'Connection to read from', destination: 'Connection to write to',
};
const DATABASE_KINDS = new Set([...DATABASES, 'MongoDBResource']);

/** The library's text about a resource key is for people who write YAML. Anything else it says is worth reading. */
export const connectionHelp = (description: unknown) =>
  typeof description === 'string' && !/^(optional )?((the )?(key|name)( \([^)]*\))? of|(optional )?resource key|resource_key)\b/i.test(description.trim()) ? description : CONNECTION_HELP;

/** "Slack connection" when only one kind fits, "Database connection" when it can be any database, otherwise "Connection". */
export function connectionLabel(field: Field, catalog: Array<ConnectionType & { component_type?: string }>, name = ''): string | undefined {
  const wanted = wantedTypes(field);
  if (!wanted?.length) return undefined;
  const service = wantedService(field);
  if (service) return `${service} connection`;
  const role = ROLES[name.replace(/_resource_(key|name)$/, '')];
  if (role) return role;
  const types = typesToSetUp(catalog, wanted);
  if (wanted.length > 1 && wanted.every((w) => DATABASE_KINDS.has(w))) return 'Database connection';
  return types.length === 1 ? `${connectionName(types[0].name)} connection` : 'Connection';
}
