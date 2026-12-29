import { describe, it, expect } from 'vitest';
import { buildKnowledgeGraphConfig, passagesIn } from './knowledgeGraph';

const form = {
  assetName: 'tickets_graph', upstreamAssetKey: 'tickets', idColumn: 'id', textColumn: 'body', provider: 'openai', model: 'gpt-5.4-mini',
  apiKeyEnvVar: 'OPENAI_API_KEY', entityTypes: '',
};

describe('buildKnowledgeGraphConfig', () => {
  it('writes to a file when no graph database is picked', () => {
    const c = buildKnowledgeGraphConfig(form);
    expect(c.steps.map((s: any) => s.op)).toEqual(['chunk', 'extract', 'resolve', 'write_graph']);
    expect(c.steps[3]).toMatchObject({ provider: 'networkx', path: './tickets_graph.json' });
    expect(c.steps[1]).not.toHaveProperty('entity_types');
    expect(c).not.toHaveProperty('graph_resource_key');
  });

  it('leaves the address to the connection when one is picked', () => {
    const c = buildKnowledgeGraphConfig({ ...form, graphStore: { key: 'neo', provider: 'neo4j', label: 'Neo4j', dedicated: true } });
    expect(c.graph_resource_key).toBe('neo');
    expect(c.steps[3]).toEqual({ id: 'graph', op: 'write_graph', sync_mode: 'replace_sources', graph_name: 'tickets_graph', provider: 'neo4j' });
  });

  it('reads the passages a knowledge base already made, without splitting them again', () => {
    const c = buildKnowledgeGraphConfig({ ...form, fromKnowledgeBase: true });
    expect(c.steps.map((s: any) => s.op)).toEqual(['extract', 'resolve', 'write_graph']);
  });

  it('leaves the key to the model connection when one is picked', () => {
    const c = buildKnowledgeGraphConfig({ ...form, modelConnection: 'ai' });
    expect(c.llm_resource_key).toBe('ai');
    expect(c.steps[1]).not.toHaveProperty('api_key_env_var');
  });

  it('lists the knowledge bases that have passages to read', () => {
    const base = (attributes: object) => ({ component_type: 'dagster_community_components.ContextEngineeringPipelineComponent', attributes: { id_column: 'doc_id', ...attributes } });
    expect(passagesIn([
      base({ asset_name: 'docs_kb' }), base({ asset_name: 'in_warehouse', execution_mode: 'sql' }), base({ asset_name: 'split', per_step_ops: true }),
      { component_type: 'dagster_community_components.DataframeFromCsvComponent', attributes: { asset_name: 'rows', id_column: 'x' } },
    ])).toEqual([{ assetName: 'docs_kb', idColumn: 'doc_id' }]);
  });

  it('names the model the way litellm expects, and splits the things to look for', () => {
    const step = (f: object) => buildKnowledgeGraphConfig({ ...form, ...f }).steps[1];
    expect(step({ provider: 'anthropic', model: 'claude-x', entityTypes: 'person, , product' })).toMatchObject({ model: 'anthropic/claude-x', entity_types: ['person', 'product'] });
    expect(step({ provider: 'gemini', model: 'gemini/g' }).model).toBe('gemini/g');
  });
});
