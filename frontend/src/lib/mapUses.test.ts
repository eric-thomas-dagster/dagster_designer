import { describe, expect, it } from 'vitest';
import { connectionsUsed, mapUses, usedThrough } from './mapUses';

const P = 'dagster_community_components.';
const box = (id: string, x = 0, y = 0) => ({ id, assetKey: id, x, y, width: 200, height: 100 });
const uses = (...names: string[]) => names.map((n) => ({ server_resource_key: n }));
const kb = { id: 'kb', label: 'kb', is_asset_factory: false, component_type: `${P}ContextEngineeringPipelineComponent`, attributes: { asset_name: 'docs_kb', steps: [{ op: 'embed' }, { op: 'write_vector_store', provider: 'qdrant' }] } };
const flow = { id: 'f', label: 'f', is_asset_factory: false, component_type: `${P}AgenticPipelineComponent`, attributes: { asset_name_prefix: 'help', steps: [{ id: 'answer', op: 'tool_use_loop', mcp_servers: uses('docs_kb_lookup', 'github') }, { id: 'email', op: 'llm_call', source: 'answer' }] } };
const single = { id: 's', label: 's', is_asset_factory: false, component_type: `${P}LiteLLMAgentComponent`, attributes: { asset_name: 'helper', mcp_servers: uses('github', 'notion') } };

describe('what the steps on the map use', () => {
  it('puts what an agent can use right under it, a knowledge base on the map too', () => {
    const { tags } = mapUses([kb, flow], [box('docs_kb'), box('help_answer', 300), box('help_email', 600, 50)], false);
    expect(tags.filter((t) => t.kind === 'agent').map((t) => [t.id, t.names])).toEqual([['uses:docs_kb:0', ['help_answer']]]);
    expect(tags.filter((t) => t.kind !== 'agent')).toEqual([
      { id: 'uses:help_answer:0', names: ['docs_kb'], kind: 'tool', through: [], more: 0, x: 300, y: 103, width: 200 },
      { id: 'uses:help_answer:1', names: ['github'], kind: 'tool', through: [], more: 0, x: 300, y: 127, width: 200 },
    ]);
  });
  it('gives each step its own tag for the same tool', () => {
    const { tags } = mapUses([flow, single], [box('help_answer'), box('helper', 300)], false);
    expect(tags.filter((t) => t.names[0] === 'github').map((t) => t.id)).toEqual(['uses:help_answer:1', 'uses:helper:0']);
  });
  it('leaves out agents that are not on the map', () => {
    expect(mapUses([kb, flow, single], [box('docs_kb')], true)).toEqual({ tags: [], hasConnections: false });
  });
  it('shows which steps use a connection, for any step, only when asked', () => {
    const slack = { id: 'slack', label: 'slack', is_asset_factory: false, component_type: `${P}SlackResourceComponent`, attributes: { resource_key: 'team_slack' } };
    const post = { id: 'post', label: 'post', is_asset_factory: false, component_type: `${P}SlackMessageComponent`, attributes: { asset_name: 'post', slack_resource_key: 'team_slack', note: 'team_slack' } };
    const boxes = [{ ...box('post'), componentId: 'post' }, { ...box('post_log', 300), componentId: 'post' }, { ...box('other', 600), componentId: 'other' }];
    expect(mapUses([slack, post], boxes, false)).toEqual({ tags: [], hasConnections: true });
    const { tags } = mapUses([slack, post], boxes, true);
    expect(tags.map((t) => [t.names, t.kind])).toEqual([[['team_slack'], 'connection'], [['team_slack'], 'connection']]);
    expect(tags.map((t) => t.x)).toEqual([0, 300]);
  });
  it('never covers the step below: what does not fit becomes one tag', () => {
    const many = { ...single, attributes: { asset_name: 'helper', mcp_servers: uses('a', 'b', 'c', 'd', 'e', 'f') } };
    const tight = mapUses([many], [box('helper'), box('next', 0, 145)], false).tags;
    expect(tight.map((t) => t.names)).toEqual([['a'], ['b', 'c', 'd', 'e', 'f']]);
    expect(tight.every((t) => t.y + 21 < 145)).toBe(true);
    expect(mapUses([many], [box('helper')], false).tags).toHaveLength(4);
  });
  it('follows what a connection or tool uses in turn, and stops when it comes round again', () => {
    const c = (type: string, attributes: Record<string, any>) => ({ id: attributes.resource_key, label: '', is_asset_factory: false, component_type: `${P}${type}`, attributes });
    const parts = [
      c('MemoryResourceComponent', { resource_key: 'memory', store_resource_key: 'db' }), c('PostgresResourceComponent', { resource_key: 'db', secrets_resource_key: 'vault' }),
      c('VaultResourceComponent', { resource_key: 'vault', audit_resource_key: 'memory' }), c('KnowledgeSearchServerComponent', { resource_key: 's', mcp_server_resource_key: 'search', vector_store_resource_key: 'db' }),
    ];
    const known = new Set(['memory', 'db', 'vault']);
    expect(usedThrough(parts, 'memory', known)).toEqual(['db', 'vault']);
    expect(usedThrough(parts, 'search', known)).toEqual(['db', 'vault', 'memory']);
    expect(usedThrough(parts, 'unknown', known)).toEqual([]);
  });
  it('finds connections in nested settings, but not an agent\'s servers or plain text', () => {
    const known = new Set(['db', 'llm', 'github']);
    expect(connectionsUsed({ title: 'db', steps: [{ llm_resource_key: 'llm', mcp_servers: [{ server_resource_key: 'github' }] }], store: { graph_resource_key: 'db' } }, known)).toEqual(['llm', 'db']);
  });
});
