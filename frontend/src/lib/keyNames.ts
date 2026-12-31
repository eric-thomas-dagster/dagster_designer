import { ANSWER_PROVIDERS } from './ragQuery';

/** What the key of a model is usually called. `model` is written as LiteLLM takes it: `mistral/mistral-small-latest`, or a bare name. */
export function modelKeyName(model: string): string {
  const [first, rest] = model.trim().toLowerCase().split('/');
  if (rest !== undefined && /^\w+$/.test(first)) return ANSWER_PROVIDERS[first]?.apiKeyEnvVar ?? `${first.toUpperCase()}_API_KEY`;
  return first.startsWith('claude') ? 'ANTHROPIC_API_KEY' : first.startsWith('gemini') ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY';
}

/** The name of the key after another model is picked: the new one's usual key, unless the name was somebody's own. */
export function keyForModel(key: string, was: string, now: string): string {
  const old = modelKeyName(was), next = modelKeyName(now);
  const usual = key === old || Object.values(ANSWER_PROVIDERS).some((p) => p.apiKeyEnvVar === key);
  return old !== next && usual ? next : key;
}

/** The name `agent_tools.settings_from` and `web_service_tools.settings` keep a new tool server's key under; null while there is nothing to go by. */
export function serverKeyName(form: string, answers: Record<string, unknown>): string | null {
  const name = String((form === 'program_server' ? answers.key_name : answers.resource_key) ?? '').trim();
  if (!/^[A-Za-z_]\w*$/.test(name)) return null;
  return form === 'program_server' ? name : `${name}_KEY`.toUpperCase();
}
