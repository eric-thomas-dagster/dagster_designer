/**
 * Logic for the database-to-database replication wizard: copy one table from a source database to a target database
 * (via the DatabaseReplicationComponent). Pure functions so they can be tested without React.
 */
import { sanitizeAssetName } from './ingestionWizardFlow';

export const REPLICATION_COMPONENT = 'DatabaseReplicationComponent';
export const isReplicationType = (componentType: string) =>
  componentType.slice(componentType.lastIndexOf('.') + 1) === REPLICATION_COMPONENT;

export type ReplicationMode = 'full_refresh' | 'incremental' | 'snapshot' | 'truncate';

export type Endpoint = {
  type: string;
  /** How the connection is supplied: the name of an environment variable, or the connection URL itself. */
  mode: 'env' | 'url';
  envName: string;
  url: string;
};

export type ReplicationChoice = {
  source: Endpoint;
  target: Endpoint;
  sourceTable: string;
  targetTable: string;
  selectColumns: string[];
  whereClause: string;
  mode: ReplicationMode;
  incrementalColumn: string;
  primaryKey: string[];
};

export const NEW_ENDPOINT: Endpoint = { type: '', mode: 'env', envName: '', url: '' };

export const DEFAULT_REPLICATION: ReplicationChoice = {
  source: NEW_ENDPOINT,
  target: NEW_ENDPOINT,
  sourceTable: '',
  targetTable: '',
  selectColumns: [],
  whereClause: '',
  mode: 'full_refresh',
  incrementalColumn: '',
  primaryKey: [],
};

export const MODES: { value: ReplicationMode; label: string; description: string }[] = [
  { value: 'full_refresh', label: 'Full refresh', description: 'Drop the target table and reload everything each run.' },
  { value: 'incremental', label: 'Incremental', description: 'Copy only new or changed rows, using a column that increases over time. Upserts when a primary key is set.' },
  { value: 'snapshot', label: 'Snapshot', description: 'Reload everything each run and add a timestamp, so earlier loads are kept.' },
  { value: 'truncate', label: 'Truncate and load', description: 'Empty the target table, then load everything. Keeps the table definition.' },
];

export const DB_LABELS: Record<string, string> = {
  postgres: 'Postgres', mysql: 'MySQL', mariadb: 'MariaDB', mssql: 'SQL Server', oracle: 'Oracle', db2: 'Db2',
  snowflake: 'Snowflake', bigquery: 'BigQuery', redshift: 'Redshift', databricks: 'Databricks', duckdb: 'DuckDB',
  clickhouse: 'ClickHouse', sqlite: 'SQLite',
};
export const DB_TYPES = Object.keys(DB_LABELS);

/** Connection-string shapes for the databases where the shape is well known. */
export const URL_EXAMPLES: Record<string, string> = {
  postgres: 'postgres://user:password@host:5432/database',
  mysql: 'mysql://user:password@host:3306/database',
  mariadb: 'mariadb://user:password@host:3306/database',
  mssql: 'sqlserver://user:password@host:1433?database=name',
  oracle: 'oracle://user:password@host:1521/service',
  snowflake: 'snowflake://user:password@account/database/schema?warehouse=WH',
  redshift: 'redshift://user:password@host:5439/database',
  clickhouse: 'clickhouse://user:password@host:9000/database',
  duckdb: 'duckdb:///path/to/file.duckdb',
  sqlite: 'sqlite:///path/to/file.db',
};

export const suggestedEndpointEnv = (side: 'source' | 'target', type: string) =>
  `${side}_${type || 'database'}_url`.toUpperCase().replace(/[^A-Z0-9]+/g, '_');

const TABLE_NAME = /^[A-Za-z_][\w$]*(\.[A-Za-z_][\w$]*){0,2}$/;

const endpointProblem = (side: string, e: Endpoint): string | null => {
  if (!e.type) return `Pick the ${side} database type.`;
  return (e.mode === 'env' ? e.envName.trim() : e.url.trim()) ? null : `Enter the ${side} connection.`;
};

export const connectionsProblem = (c: ReplicationChoice) => endpointProblem('source', c.source) ?? endpointProblem('target', c.target);

export const tablesProblem = (c: ReplicationChoice) => {
  if (!TABLE_NAME.test(c.sourceTable.trim())) return 'Enter the source table as table or schema.table.';
  if (!TABLE_NAME.test(c.targetTable.trim())) return 'Enter the target table as table or schema.table.';
  return null;
};

export const modeProblem = (c: ReplicationChoice) =>
  c.mode === 'incremental' && !c.incrementalColumn.trim() ? 'Enter the column that increases over time, so only new rows are copied.' : null;

/** The default asset name: the target table, without its schema. */
export const defaultReplicationAssetName = (c: ReplicationChoice) =>
  sanitizeAssetName(c.targetTable.split('.').pop() ?? '') || 'replicated_table';

const side = (name: 'source' | 'target', e: Endpoint) => ({
  [`${name}_type`]: e.type,
  ...(e.mode === 'env' ? { [`${name}_connection_env_var`]: e.envName.trim() } : { [`${name}_connection`]: e.url.trim() }),
});

export type ReplicationDetails = { groupName: string; description: string };

export function buildReplicationAttributes(assetName: string, c: ReplicationChoice, details: ReplicationDetails): Record<string, unknown> {
  const attrs: Record<string, unknown> = {
    asset_name: sanitizeAssetName(assetName),
    ...side('source', c.source),
    ...side('target', c.target),
    source_table: c.sourceTable.trim(),
    target_table: c.targetTable.trim(),
    mode: c.mode,
  };
  if (c.mode === 'incremental') {
    attrs.incremental_column = c.incrementalColumn.trim();
    if (c.primaryKey.length) attrs.primary_key = c.primaryKey;
  }
  if (c.selectColumns.length) attrs.select_columns = c.selectColumns;
  if (c.whereClause.trim()) attrs.where_clause = c.whereClause.trim();
  if (details.groupName.trim()) attrs.group_name = details.groupName.trim();
  if (details.description.trim()) attrs.description = details.description.trim();
  return attrs;
}

export const replicationEnvVars = (c: ReplicationChoice): string[] =>
  [c.source, c.target].filter((e) => e.mode === 'env' && e.envName.trim()).map((e) => e.envName.trim());

export const describeReplication = (c: ReplicationChoice) =>
  `${DB_LABELS[c.source.type] ?? c.source.type} ${c.sourceTable} → ${DB_LABELS[c.target.type] ?? c.target.type} ${c.targetTable}`;

/** Comma-separated text to a trimmed list. */
export const splitList = (text: string) => text.split(',').map((s) => s.trim()).filter(Boolean);
