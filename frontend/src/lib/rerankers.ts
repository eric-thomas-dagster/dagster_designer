/** Which AI can put the passages of a search in a better order: the ones whose key is saved in the project. */
import type { Reranker } from './agentLookups';
import { nameOf } from './backupModel';
import { modelName } from './knowledgeStores';
import { ANSWER_PROVIDERS } from './ragQuery';

/** Made for it, so faster and cheaper than an AI that chats. */
const MADE_FOR_IT = [
  { model: 'cohere/rerank-v3.5', key: 'COHERE_API_KEY', label: 'Cohere (made for this)' },
  { model: 'voyage/rerank-2.5', key: 'VOYAGE_API_KEY', label: 'Voyage (made for this)' },
];
const ALL = [
  ...MADE_FOR_IT,
  // `llm/` has a chat model do it.
  ...Object.entries(ANSWER_PROVIDERS).map(([id, p]) => ({ model: `llm/${modelName(id, p.model)}`, key: p.apiKeyEnvVar, label: nameOf(modelName(id, p.model)) })),
];
export const RERANK_KEYS = [...new Set(ALL.map((r) => r.key))];

export function rerankersFor(keys: { name: string; filled_in: boolean }[]) {
  const there = new Set(keys.filter((k) => k.filled_in).map((k) => k.name));
  return ALL.filter((r) => there.has(r.key));
}

export const rerankerName = (r: NonNullable<Reranker>) => ALL.find((x) => x.model === r.model)?.label ?? nameOf(r.model.replace(/^llm\//, ''));
