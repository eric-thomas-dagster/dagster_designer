/** How template steps reach an AI model. */
import type { ModelChoice } from '@/components/KnowledgeFields';

export type Components = { component_type?: string; attributes?: Record<string, any> }[];

/** How a step reaches an AI model: through a LiteLLM connection as it is, or with the key any other connection keeps. */
export function accountOf(components: Components, m: ModelChoice): Record<string, string> {
  const connection = m.connection ? components.find((c) => c.attributes?.resource_key === m.connection) : undefined;
  if (connection && /LiteLLMResource/.test(connection.component_type ?? '')) return { resource_key: m.connection };
  const key = connection?.attributes?.api_key_env_var || m.apiKeyEnvVar.trim();
  return key ? { api_key_env_var: String(key) } : {};
}

/** The key the chosen model already uses, when it's OpenAI's: then the voice steps need no other. */
export function openAiKeyOf(components: Components, m: ModelChoice): string | undefined {
  return m.provider === 'openai' ? accountOf(components, m).api_key_env_var : undefined;
}
