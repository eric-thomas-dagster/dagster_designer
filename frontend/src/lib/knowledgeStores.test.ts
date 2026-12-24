import { describe, it, expect } from 'vitest';
import { AI_MODELS, choicesIn, defaultChoice, GRAPH_STORES, nameInStore, VECTOR_STORES } from './knowledgeStores';

const c = (cls: string, resource_key: string) => ({ component_type: `dagster_community_components.${cls}Component`, attributes: { resource_key } });

describe('knowledge stores', () => {
  it('knows which store each connection is', () => {
    const all = [c('PostgresResource', 'pg'), c('QdrantResource', 'q'), c('Neo4jResource', 'neo'), c('LiteLLMResource', 'ai'), c('SlackResource', 's')];
    expect(choicesIn(all, VECTOR_STORES).map((x) => [x.key, x.provider])).toEqual([['pg', 'pgvector'], ['q', 'qdrant']]);
    expect(choicesIn(all, GRAPH_STORES).map((x) => [x.key, x.provider])).toEqual([['pg', 'postgres'], ['neo', 'neo4j']]);
    expect(choicesIn(all, AI_MODELS).map((x) => x.key)).toEqual(['ai']);
  });

  it('picks a vector database without asking, but never a Postgres', () => {
    expect(defaultChoice(choicesIn([c('PostgresResource', 'pg'), c('QdrantResource', 'q')], VECTOR_STORES))?.key).toBe('q');
    expect(defaultChoice(choicesIn([c('PostgresResource', 'pg')], VECTOR_STORES))).toBeUndefined();
  });

  it('gives Pinecone a name it accepts', () => {
    expect(nameInStore('pinecone', 'Docs_site_kb')).toBe('docs-site-kb');
    expect(nameInStore('pinecone', `${'a'.repeat(44)}_kb`)).toBe('a'.repeat(44));
    expect(nameInStore('qdrant', 'docs_kb')).toBe('docs_kb');
  });
});
