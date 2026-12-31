import { ANSWER_PROVIDERS } from './ragQuery';

/** What the key of a model is usually called. `model` is written as LiteLLM takes it: `mistral/mistral-small-latest`, or a bare name. */
export function modelKeyName(model: string): string {
  const [first, rest] = model.trim().toLowerCase().split('/');
  if (rest !== undefined && /^\w+$/.test(first)) return ANSWER_PROVIDERS[first]?.apiKeyEnvVar ?? `${first.toUpperCase()}_API_KEY`;
  return first.startsWith('claude') ? 'ANTHROPIC_API_KEY' : first.startsWith('gemini') ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY';
}

/** The name `agent_tools.settings_from` and `web_service_tools.settings` keep a new tool server's key under; null while there is nothing to go by. */
export function serverKeyName(form: string, answers: Record<string, unknown>): string | null {
  const name = String((form === 'program_server' ? answers.key_name : answers.resource_key) ?? '').trim();
  if (!/^[A-Za-z_]\w*$/.test(name)) return null;
  return form === 'program_server' ? name : `${name}_KEY`.toUpperCase();
}
