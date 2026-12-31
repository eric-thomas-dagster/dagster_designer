import { describe, expect, it } from 'vitest';
import type { ComponentInstance } from '@/types';
import { agentWith, both, looksPrivate, readersIn, readsTables, sameTable, tableDocs, tablesTool, toolOf, withSaved } from './agentTables';
import { listsTables } from './watchDatabase';

const step = (id: string, type: string, attributes: Record<string, any>) => ({ id, label: id, component_type: `dagster_community_components.${type}`, attributes }) as unknown as ComponentInstance;
const found = [{ schema: 'sales', name: 'Orders', columns: [{ name: 'id', type: 'integer' }, { name: 'card_number', type: 'text' }] }];

describe('agent tables', () => {
  it('keeps what nobody should read out unticked at first', () => {
    for (const c of ['password', 'api_key', 'apiKey', 'Card Number', 'ssn', 'reset_token', 'IBAN']) expect(looksPrivate(c), c).toBe(true);
    for (const c of ['id', 'email', 'passenger', 'discard_reason', 'account_id', 'spin', 'tokens_used', 'cardinality']) expect(looksPrivate(c), c).toBe(false);
  });
  it('makes a tool from the ticked tables, and changes that same one next time', () => {
    const [t] = withSaved(found);
    const made = tablesTool([step('x', 'Thing', { resource_key: 'shop_pg_tables' })], 'shop_pg', [{ ...t, about: ' One row per order. ' }]);
    expect(made).toMatchObject({
      name: 'shop_pg_2_tables', mcp_server_resource_key: 'shop_pg_2_tables', sql_resource_key: 'shop_pg',
      tables: [{ table: 'sales.Orders', description: 'One row per order.', hidden_columns: ['card_number'], columns: { id: { type: 'integer' }, card_number: { type: 'text' } } }],
    });
    const { name, ...attributes } = made;
    attributes.tables[0].required_filter = "status <> 'test'";
    const project = [step(name, 'ContextSqlToolServerComponent', attributes)];
    expect(toolOf(project, 'shop_pg')?.id).toBe(name);
    expect(toolOf(project, 'other')).toBeUndefined();
    const again = withSaved(found, attributes.tables);
    expect([again[0].about, again[0].columns.map((c) => c.shown)]).toEqual(['One row per order.', [true, false]]);
    const now = tablesTool(project, 'shop_pg', [{ ...again[0], columns: again[0].columns.map((c) => ({ ...c, shown: true })) }]);
    expect(now.mcp_server_resource_key).toBe(name);
    expect(now.tables[0].required_filter).toBe("status <> 'test'");
    expect(now.tables[0]).not.toHaveProperty('hidden_columns');
  });
  it('can keep what agents know in a repository, and come back', () => {
    const tables = withSaved(found), place = { repo: 'acme/notes', branch: 'main', folder: 'context', tokenEnv: 'GITHUB_TOKEN' };
    const { name, ...here } = tablesTool([], 'shop_pg', tables, [{ name: 'Orders', table: 'sales.Orders', how: 'count' }]);
    const { name: _n, ...there } = tablesTool([step(name, 'ContextSqlToolServerComponent', here)], 'shop_pg', tables, [], { place });
    expect(there).toMatchObject({ context_repo: 'acme/notes', context_ref: 'main', context_path: 'context', context_github_token_env_var: 'GITHUB_TOKEN', mcp_server_resource_key: here.mcp_server_resource_key });
    expect([there.tables, there.metrics, readsTables(there)]).toEqual([undefined, undefined, true]);
    const back = tablesTool([step(name, 'ContextSqlToolServerComponent', there)], 'shop_pg', tables, []);
    expect(back.tables).toHaveLength(1);
    expect(back).not.toHaveProperty('context_repo');
  });
  it('knows a table written by hand, and keeps what was said about it', () => {
    const orders = [{ schema: 'main', name: 'orders', columns: [{ name: 'id', type: 'INTEGER' }, { name: 'Card', type: 'TEXT' }, { name: 'note', type: 'TEXT' }] }];
    const byHand = { table: 'orders', grain: 'id', hidden_columns: ['card'], columns: { id: 'The number on the receipt' } };
    const read = withSaved(orders, [byHand]);
    expect(read[0].columns.map((c) => c.shown)).toEqual([true, false, true]);
    expect(tableDocs(read, [byHand])).toEqual([{ table: 'orders', grain: 'id', hidden_columns: ['Card'], columns: { id: { description: 'The number on the receipt', type: 'INTEGER' }, Card: { type: 'TEXT' }, note: { type: 'TEXT' } } }]);
    expect(both([byHand], [{ table: 'main.orders' }, { table: 'main.items' }], (a, b) => sameTable(a.table, b.table)).map((t) => t.table)).toEqual(['orders', 'main.items']);
  });
  it('keeps its key numbers, and drops them only when they were taken away', () => {
    const tables = withSaved(found), count = { name: 'Orders', table: 'sales.Orders', how: 'count' as const };
    const { name, ...attributes } = tablesTool([], 'shop_pg', tables, [count]);
    expect(attributes.metrics).toMatchObject([{ name: 'Orders', table: 'sales.Orders', expression: 'COUNT(*)' }]);
    const project = [step(name, 'ContextSqlToolServerComponent', attributes)];
    expect(tablesTool(project, 'shop_pg', tables).metrics).toHaveLength(1);
    expect(tablesTool(project, 'shop_pg', tables, []).metrics).toEqual([]);
    expect(tablesTool([], 'shop_pg', tables, [])).not.toHaveProperty('metrics');
  });
  it('is not taken for a tool with its own login or files', () => {
    expect(readsTables({ mcp_server_resource_key: 'a', duckdb_path: 'x', tables: [] })).toBe(false);
    expect(readsTables({ mcp_server_resource_key: 'a', sql_resource_key: 'x', context_local_dir: 'c' })).toBe(false);
  });
  it('can be ticked in agents that look things up, and in nothing else', () => {
    const project = [
      step('helper', 'AgenticPipelineComponent', { steps: [{ id: 'sort', op: 'classify' }, { id: 'answer', op: 'tool_use_loop', mcp_servers: [{ server_resource_key: 'other' }] }] }),
      step('writer', 'AgenticPipelineComponent', { steps: [{ id: 'a', op: 'llm_call' }] }), step('orders', 'FileIngestionComponent', {}),
    ];
    const [reader, ...rest] = readersIn(project, 't');
    expect([reader.label, reader.on, rest.length]).toEqual(['helper', false, 0]);
    expect(reader.change(true).steps).toEqual([{ id: 'sort', op: 'classify' }, { id: 'answer', op: 'tool_use_loop', mcp_servers: [{ server_resource_key: 'other' }, { server_resource_key: 't' }] }]);
    expect(agentWith('t').settings.steps[0].mcp_servers).toEqual([{ server_resource_key: 't' }]);
  });
});

describe('databases an agent can be given', () => {
  const c = (type: string, filled = true) => ({ component_type: `dagster_community_components.${type}`, keys: [{ name: 'PW', filled_in: filled }] });
  it('are those whose tables can be listed, once their keys are filled in', () => {
    expect(['DuckDBResourceComponent', 'PostgresResourceComponent', 'SnowflakeResourceComponent'].every((t) => listsTables(c(t)))).toBe(true);
    expect(listsTables(c('SlackResourceComponent'))).toBe(false);
    expect(listsTables(c('PostgresResourceComponent', false))).toBe(false);
  });
});
