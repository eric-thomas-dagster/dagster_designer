import { describe, expect, it } from 'vitest';
import { layoutLeftToRight } from './graphLayout';
import { connectionsUsed, definedBy, mapUses, usedThrough, usesForLayout } from './mapUses';

const P = 'dagster_community_components.';
const box = (id: string, x = 0, y = 0) => ({ id, assetKey: id, x, y, width: 200, height: 100 });
const uses = (...names: string[]) => names.map((n) => ({ server_resource_key: n }));
const kb = { id: 'kb', label: 'kb', is_asset_factory: false, component_type: `${P}ContextEngineeringPipelineComponent`, attributes: { asset_name: 'docs_kb', steps: [{ op: 'embed' }, { op: 'write_vector_store', provider: 'qdrant' }] } };
const flow = { id: 'f', label: 'f', is_asset_factory: false, component_type: `${P}AgenticPipelineComponent`, attributes: { asset_name_prefix: 'help', steps: [{ id: 'answer', op: 'tool_use_loop', mcp_servers: uses('docs_kb_lookup', 'github') }, { id: 'email', op: 'llm_call', source: 'answer' }] } };
const single = { id: 's', label: 's', is_asset_factory: false, component_type: `${P}LiteLLMAgentComponent`, attributes: { asset_name: 'helper', mcp_servers: uses('github', 'notion') } };

describe('what the steps on the map use', () => {
  it('joins an agent to a knowledge base on the map, and lists its other tools right under it', () => {
    const { lines, lists } = mapUses([kb, flow], [box('docs_kb'), box('help_answer', 300), box('help_email', 600, 50)], false);
    expect(lines).toEqual([{ id: 'uses:docs_kb>help_answer', from: 'docs_kb', to: 'help_answer' }]);
    expect(lists).toEqual([{ id: 'uses:help_answer', on: 'help_answer', uses: [{ names: ['github'], kind: 'tool', through: [], label: 'github', x: 0, width: 77 }], x: 361.5, y: 100, width: 77, height: 42, from: 38.5 }]);
  });
  it('gives each step its own list, with the same tool in both', () => {
    const { lists } = mapUses([flow, single], [box('help_answer'), box('helper', 300)], false);
    expect(lists.map((l) => [l.on, l.uses.map((u) => u.names[0])])).toEqual([['help_answer', ['docs_kb_lookup', 'github']], ['helper', ['github', 'notion']]]);
  });
  it('finds what holds the settings of a tag, and not a step that only uses it', () => {
    const post = { id: 'post', label: 'post', is_asset_factory: false, component_type: `${P}SlackMessageComponent`, attributes: { asset_name: 'post', resource_key: 'team_slack' } };
    const slack = { id: 'slack', label: 'slack', is_asset_factory: false, component_type: `${P}SlackResourceComponent`, attributes: { resource_key: 'team_slack' } };
    const tool = { id: 'gh', label: 'gh', is_asset_factory: false, component_type: `${P}HostedMcpServerComponent`, attributes: { mcp_server_resource_key: 'github' } };
    expect(['team_slack', 'github', 'docs_kb', 'gone'].map((n) => definedBy([post, slack, tool, kb], n)?.id)).toEqual(['slack', 'gh', 'kb', undefined]);
  });
  it('shows what a step on Dagster+ says it uses', () => {
    const { lists, hasConnections } = mapUses([], [{ ...box('answer'), resources: ['slack', 'docs'] }, { ...box('plain', 300), resources: [] }], true);
    expect([hasConnections, lists.map((l) => [l.on, l.uses.map((u) => u.names[0])])]).toEqual([true, [['answer', ['slack', 'docs']]]]);
  });
  it('leaves out agents that are not on the map', () => {
    expect(mapUses([kb, flow, single], [box('docs_kb')], true)).toEqual({ lists: [], lines: [], hasConnections: false });
  });
  it('shows which steps use a connection, for any step, only when asked', () => {
    const slack = { id: 'slack', label: 'slack', is_asset_factory: false, component_type: `${P}SlackResourceComponent`, attributes: { resource_key: 'team_slack' } };
    const post = { id: 'post', label: 'post', is_asset_factory: false, component_type: `${P}SlackMessageComponent`, attributes: { asset_name: 'post', slack_resource_key: 'team_slack', note: 'team_slack' } };
    const boxes = [{ ...box('post'), componentId: 'post' }, { ...box('post_log', 300), componentId: 'post' }, { ...box('other', 600), componentId: 'other' }];
    expect(mapUses([slack, post], boxes, false)).toEqual({ lists: [], lines: [], hasConnections: true });
    const { lists } = mapUses([slack, post], boxes, true);
    expect(lists.map((l) => [l.on, l.uses.map((u) => [u.names, u.kind])])).toEqual([['post', [[['team_slack'], 'connection']]], ['post_log', [[['team_slack'], 'connection']]]]);
  });
  it('keeps tags on one level, clear of each other and of other steps: what does not fit shares the last tag', () => {
    const many = { ...single, attributes: { asset_name: 'helper', mcp_servers: uses('one_tool', 'two_tool', 'three_tool', 'four_tool', 'five_tool') } };
    const wide = mapUses([many], [box('helper')], false).lists[0];
    expect(wide.uses.map((u) => u.label)).toEqual(['one_tool', 'two_tool', '3 more']);
    wide.uses.slice(1).forEach((u, i) => expect(u.x).toBeGreaterThan(wide.uses[i].x + wide.uses[i].width));
    expect(wide.x).toBeGreaterThanOrEqual(-58);
    const three = { ...single, attributes: { asset_name: 'helper', mcp_servers: uses('one_tool', 'two_tool', 'a_much_longer_tool') } };
    const squeezed = mapUses([three], [box('helper')], false).lists[0];
    expect(squeezed.uses.map((u) => u.label)).toEqual(['one_tool', 'two_tool', 'a_much_longer_tool']);
    expect(squeezed.width).toBeLessThanOrEqual(316);
    const tight = mapUses([many], [box('helper'), box('next', 0, 130), box('beside', 220)], false).lists[0];
    expect(tight.uses.map((u) => u.label)).toEqual(['one_tool', '4 more']);
    expect(tight.y + tight.height).toBeLessThan(130);
    expect(tight.x + tight.width).toBeLessThan(210);
  });
  it('shows what the resources of a live step use in turn, and names those that share the last tag', () => {
    const live = { ...box('answer'), resources: ['docs_search', 'expert', 'github_search', 'slack_chat_tools'], reaches: { docs_search: ['docs_kb'], github_search: ['github_kb'] } };
    const { uses: tags } = mapUses([], [live], true).lists[0];
    expect(tags[0].label).toBe('docs_search › docs_kb');
    expect(tags[tags.length - 1].label).toBe('3 more');
    const narrow = mapUses([], [{ ...live, width: 90 }, { ...box('beside', 110), y: 60 }], true).lists[0].uses;
    expect(narrow.map((t) => t.label)).toEqual(['4 resources']);
    expect(tags[tags.length - 1].rest).toEqual(['expert', 'github_search › github_kb', 'slack_chat_tools']);
  });
  it('has the map arranged with a knowledge base left of its agent, and room for lists', () => {
    const steps = ['docs_kb', 'help_answer', 'help_email'].map((id) => ({ id, assetKey: id }));
    const { edges, room } = usesForLayout([kb, flow], steps, false);
    expect(room).toEqual({ below: 42, between: 0 });
    const at = layoutLeftToRight(steps.map((s) => ({ id: s.id, group: 'help' })), [{ source: 'help_answer', target: 'help_email' }, ...edges]);
    const [a, b, c] = steps.map((s) => at.get(s.id)!);
    expect(a.x < b.x && b.x < c.x && a.y === b.y).toBe(true);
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
