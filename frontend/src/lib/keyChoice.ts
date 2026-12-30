import type { AiProvidersStatus } from '@/services/api';
import { HOSTED_MODELS, hostedAt } from './aiModels';

/** Settings > Designer's AI: one button per service, and only the clicked one's fields. */
export const HERE = 'Ollama or LM Studio';
export const KEY_CHOICES = ['OpenAI', 'Claude', ...HOSTED_MODELS.map((h) => h.label), HERE];

type Saved = Partial<Pick<AiProvidersStatus, 'openai_available' | 'anthropic_available' | 'local_available' | 'local_base_url' | 'local_model' | 'local_api_key_configured'>> | null;

/** Which of the services that share one place is saved there: Gemini, Mistral, NVIDIA, Grok, OpenRouter or a model on this computer. */
export const sharedChoice = (s: Saved) => (s?.local_available ? hostedAt(s.local_base_url)?.label ?? HERE : null);

export const isSaved = (choice: string, s: Saved) =>
  choice === 'OpenAI' ? !!s?.openai_available : choice === 'Claude' ? !!s?.anthropic_available : sharedChoice(s) === choice;

/** The address and model to start from: the saved ones, or that service's own. */
export function startFrom(choice: string | null, s: Saved): { url: string; model: string } {
  const hosted = HOSTED_MODELS.find((h) => h.label === choice);
  if (hosted && !isSaved(hosted.label, s)) return { url: hosted.url, model: hosted.model };
  if (choice === HERE && !isSaved(HERE, s)) return { url: '', model: '' };
  return { url: s?.local_base_url || '', model: s?.local_model || '' };
}

const originOf = (url: string | null | undefined) => { try { return new URL(url || '').origin; } catch { return url || ''; } };

/** The saved key belongs to another service, so it must not go to this address. */
export const keyIsForAnother = (url: string, s: Saved) => !!s?.local_api_key_configured && originOf(url) !== originOf(s.local_base_url);

/** What still has to be filled in before this can be saved, if anything. */
export function missing(choice: string | null, url: string, key: string, s: Saved): 'address' | 'key' | null {
  if (!choice || choice === 'OpenAI' || choice === 'Claude') return null;
  if (!url.trim()) return 'address';
  if (hostedAt(url) && !key.trim() && (!s?.local_api_key_configured || keyIsForAnother(url, s))) return 'key';
  return null;
}
