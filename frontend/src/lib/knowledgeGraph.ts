/** The settings behind the guided "Build a knowledge graph" form (knowledge_graph_builder). */
import { extractComponentId } from './componentId';
import { KNOWLEDGE_GROUP } from './documentSources';
import type { Choice } from './knowledgeStores';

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
  /** A graph database connection in the project; none = a file in the project folder. */
  graphStore?: Choice;
  /** A model connection in the project, used instead of the API key. */
  modelConnection?: string;
  /** The source is a knowledge base: read the passages it already made, so both name the same ones. */
  fromKnowledgeBase?: boolean;
}

/** The column a knowledge base keeps its passages in. */
export const PASSAGE_COLUMN = 'chunk_text';

/** Knowledge bases whose passages a graph can read, each with the column that names the original row. */
export function passagesIn(components: Array<{ component_type: string; attributes?: Record<string, any> }>): { assetName: string; idColumn: string }[] {
  return components
    .filter((c) => extractComponentId(c.component_type) === 'context_engineering_pipeline')
    .map((c) => c.attributes || {})
    // Built inside a warehouse it's a table there, and split into one asset per step it has other names.
    .filter((a) => a.asset_name && a.id_column && a.execution_mode !== 'sql' && !a.per_step_ops)
    .map((a) => ({ assetName: String(a.asset_name), idColumn: String(a.id_column) }));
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
    ...(f.graphStore ? { graph_resource_key: f.graphStore.key } : {}),
    ...(f.modelConnection ? { llm_resource_key: f.modelConnection } : {}),
    steps: [
      ...(f.fromKnowledgeBase ? [] : [{ id: 'chunks', op: 'chunk', chunk_size: 1500, chunk_overlap: 150 }]),
      {
        id: 'relations', op: 'extract', method: 'llm', model, ...(f.modelConnection ? {} : { api_key_env_var: f.apiKeyEnvVar }),
        ...(entityTypes.length ? { entity_types: entityTypes } : {}),
      },
      { id: 'merged', op: 'resolve' },
      // Rows that changed since the last run replace what they said before, instead of adding to it.
      // Its own name, or every graph in the same database would be written into one.
      {
        id: 'graph', op: 'write_graph', sync_mode: 'replace_sources', graph_name: f.assetName,
        ...(f.graphStore ? { provider: f.graphStore.provider } : { provider: 'networkx', path: graphFile(f.assetName) }),
      },
    ],
  };
}
