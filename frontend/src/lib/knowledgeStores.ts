/** Which of a project's connections the knowledge base, graph and query screens can use, and what each one is. */
import { connectionsIn, fits, isOfType } from './connectionChoices';

interface Kind { type: string; provider: string; label: string; /** Made for this, so it's picked without asking. A Postgres is usually something else. */ dedicated: boolean }
export interface Choice { key: string; provider: string; label: string; dedicated: boolean }
type Components = Parameters<typeof connectionsIn>[0];

export const VECTOR_STORES: Kind[] = [
  { type: 'ChromaResource', provider: 'chromadb', label: 'Chroma', dedicated: true },
  { type: 'QdrantResource', provider: 'qdrant', label: 'Qdrant', dedicated: true },
  { type: 'PineconeResource', provider: 'pinecone', label: 'Pinecone', dedicated: true },
  { type: 'PostgresResource', provider: 'pgvector', label: 'Postgres', dedicated: false },
];
export const GRAPH_STORES: Kind[] = [
  { type: 'Neo4jResource', provider: 'neo4j', label: 'Neo4j', dedicated: true },
  { type: 'FalkorDBResource', provider: 'falkordb', label: 'FalkorDB', dedicated: true },
  { type: 'PostgresResource', provider: 'postgres', label: 'Postgres', dedicated: false },
];
export const AI_MODELS: Kind[] = [
  { type: 'OpenAIResource', provider: 'openai', label: 'OpenAI', dedicated: true },
  { type: 'AnthropicResource', provider: 'anthropic', label: 'Anthropic', dedicated: true },
  { type: 'GeminiResource', provider: 'gemini', label: 'Google Gemini', dedicated: true },
  // Reaches whatever is behind it, so the provider stays a choice.
  { type: 'LiteLLMResource', provider: '', label: 'LiteLLM', dedicated: true },
];

export const typesOf = (kinds: Kind[]) => kinds.map((k) => k.type);

export function choicesIn(components: Components, kinds: Kind[]): Choice[] {
  return connectionsIn(components, typesOf(kinds)).filter((c) => fits(c, typesOf(kinds))).map((c) => {
    const { provider, label, dedicated } = kinds.find((k) => isOfType(c.type, k.type))!;
    return { key: c.key, provider, label, dedicated };
  });
}

/** What a new knowledge base or graph uses unless the person picks something else. */
export const defaultChoice = (choices: Choice[]): Choice | undefined => choices.find((c) => c.dedicated);

/** The model as litellm wants it: the provider in front, which OpenAI's names don't need. NVIDIA's own names have a slash too ("meta/llama-3.1-70b-instruct"). */
export const modelName = (provider: string, model: string) => {
  const complete = provider === 'nvidia_nim' ? model.startsWith('nvidia_nim/') : model.includes('/');
  return !model || provider === 'openai' || complete ? model : `${provider}/${model}`;
};

/** A name each store accepts: Pinecone takes only lowercase letters, digits and hyphens, 45 at most. */
export const nameInStore = (provider: string, name: string) =>
  (provider === 'pinecone' ? name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 45).replace(/^-|-$/g, '') : name);
