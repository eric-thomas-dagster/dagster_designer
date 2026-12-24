import { describe, it, expect } from 'vitest';
import { buildKnowledgeGraphConfig } from './knowledgeGraph';

const form = {
  assetName: 'tickets_graph', upstreamAssetKey: 'tickets', idColumn: 'id', textColumn: 'body', provider: 'openai', model: 'gpt-4o-mini',
  apiKeyEnvVar: 'OPENAI_API_KEY', entityTypes: '', graphConnection: '',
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
    const c = buildKnowledgeGraphConfig({ ...form, graphConnection: 'neo' });
    expect(c.graph_resource_key).toBe('neo');
    expect(c.steps[3]).toEqual({ id: 'graph', op: 'write_graph', sync_mode: 'replace_sources' });
  });

  it('names the model the way litellm expects, and splits the things to look for', () => {
    const step = (f: object) => buildKnowledgeGraphConfig({ ...form, ...f }).steps[1];
    expect(step({ provider: 'anthropic', model: 'claude-x', entityTypes: 'person, , product' })).toMatchObject({ model: 'anthropic/claude-x', entity_types: ['person', 'product'] });
    expect(step({ provider: 'gemini', model: 'gemini/g' }).model).toBe('gemini/g');
  });
});
