import { describe, it, expect } from 'vitest';
import {
  DEFAULT_REPLICATION, buildReplicationAttributes, connectionsProblem, defaultReplicationAssetName, isReplicationType,
  modeProblem, replicationEnvVars, splitList, suggestedEndpointEnv, tablesProblem, type ReplicationChoice,
} from './replicationWizardFlow';

const ready = (over: Partial<ReplicationChoice> = {}): ReplicationChoice => ({
  ...DEFAULT_REPLICATION,
  source: { type: 'postgres', mode: 'env', envName: 'SRC_URL', url: '' },
  target: { type: 'snowflake', mode: 'url', envName: '', url: 'snowflake://u:p@acct/db' },
  sourceTable: 'public.orders', targetTable: 'raw.orders', ...over,
});

describe('replication wizard logic', () => {
  it('recognises the component', () => {
    expect(isReplicationType('dagster_community_components.DatabaseReplicationComponent')).toBe(true);
    expect(isReplicationType('dagster_community_components.SftpIngestionComponent')).toBe(false);
  });
  it('asks for each connection until both are complete', () => {
    expect(connectionsProblem(DEFAULT_REPLICATION)).toMatch(/source database type/);
    expect(connectionsProblem(ready({ target: { type: 'snowflake', mode: 'url', envName: '', url: '' } }))).toMatch(/target connection/);
    expect(connectionsProblem(ready())).toBeNull();
  });
  it('validates table names', () => {
    expect(tablesProblem(ready({ sourceTable: '' }))).toMatch(/source table/);
    expect(tablesProblem(ready({ targetTable: 'bad name' }))).toMatch(/target table/);
    expect(tablesProblem(ready())).toBeNull();
  });
  it('needs an increasing column for incremental mode', () => {
    expect(modeProblem(ready({ mode: 'incremental' }))).toMatch(/increases/);
    expect(modeProblem(ready({ mode: 'incremental', incrementalColumn: 'updated_at' }))).toBeNull();
    expect(modeProblem(ready())).toBeNull();
  });
  it('writes an env var for one side and a URL for the other', () => {
    const a = buildReplicationAttributes('Orders Copy', ready(), { groupName: '', description: '' });
    expect(a).toEqual({
      asset_name: 'orders_copy', source_type: 'postgres', source_connection_env_var: 'SRC_URL',
      target_type: 'snowflake', target_connection: 'snowflake://u:p@acct/db',
      source_table: 'public.orders', target_table: 'raw.orders', mode: 'full_refresh',
    });
  });
  it('writes incremental options and optional filters only when set', () => {
    const a = buildReplicationAttributes('o', ready({ mode: 'incremental', incrementalColumn: 'updated_at', primaryKey: ['id'], selectColumns: ['id', 'total'], whereClause: ' total > 0 ' }), { groupName: 'sales', description: '' });
    expect(a).toMatchObject({ incremental_column: 'updated_at', primary_key: ['id'], select_columns: ['id', 'total'], where_clause: 'total > 0', group_name: 'sales' });
    expect(buildReplicationAttributes('o', ready(), { groupName: '', description: '' }).primary_key).toBeUndefined();
  });
  it('names the asset after the target table and lists env vars', () => {
    expect(defaultReplicationAssetName(ready())).toBe('orders');
    expect(replicationEnvVars(ready())).toEqual(['SRC_URL']);
    expect(suggestedEndpointEnv('target', 'snowflake')).toBe('TARGET_SNOWFLAKE_URL');
    expect(splitList(' a, b ,,c ')).toEqual(['a', 'b', 'c']);
  });
});
