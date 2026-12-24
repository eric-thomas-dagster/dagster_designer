/** The settings behind the guided "Build a knowledge graph" form (knowledge_graph_builder). */
import { KNOWLEDGE_GROUP } from './documentSources';

export const GRAPH_CONNECTION_TYPES = ['Neo4jResource', 'FalkorDBResource', 'PostgresResource'];

export interface KnowledgeGraphForm {
  assetName: string;
  upstreamAssetKey: string;
  idColumn: string;
  textColumn: string;
  provider: string;
  model: string;
  apiKeyEnvVar: string;
  /** What to look for, e.g. "person, product". Empty = anything. */
  entityTypes: string;
  /** A graph database connection in the project; empty = a file in the project folder. */
  graphConnection: string;
}

export const graphFile = (assetName: string) => `./${assetName}.json`;

export function buildKnowledgeGraphConfig(f: KnowledgeGraphForm): Record<string, any> {
  const entityTypes = f.entityTypes.split(',').map((s) => s.trim()).filter(Boolean);
  // litellm reads the provider from the model's prefix; OpenAI's names need none.
  const model = f.provider === 'openai' || f.model.includes('/') ? f.model : `${f.provider}/${f.model}`;
  return {
    name: f.assetName,
    asset_name: f.assetName,
    group_name: KNOWLEDGE_GROUP,
    upstream_asset_key: f.upstreamAssetKey,
    id_column: f.idColumn,
    text_column: f.textColumn,
    ...(f.graphConnection ? { graph_resource_key: f.graphConnection } : {}),
    steps: [
      { id: 'chunks', op: 'chunk', chunk_size: 1500, chunk_overlap: 150 },
      {
        id: 'relations', op: 'extract', method: 'llm', model, api_key_env_var: f.apiKeyEnvVar,
        ...(entityTypes.length ? { entity_types: entityTypes } : {}),
      },
      { id: 'merged', op: 'resolve' },
      // Rows that changed since the last run replace what they said before, instead of adding to it.
      { id: 'graph', op: 'write_graph', sync_mode: 'replace_sources', ...(f.graphConnection ? {} : { provider: 'networkx', path: graphFile(f.assetName) }) },
    ],
  };
}
