/** Which models the pickers offer, given which providers are configured. */
import type { AiProgram } from '@/services/api';

export interface ModelOption {
  value: string;
  label: string;
}

export interface ProviderFlags {
  openai_available: boolean;
  anthropic_available: boolean;
  local_available?: boolean;
  local_model?: string;
  local_base_url?: string | null;
  /** The person's own Claude Code install: found on this machine, and switched on in Settings. */
  claude_code_installed?: boolean;
  claude_code_enabled?: boolean;
  /** false = installed but not signed in; null/undefined = unknown (still offered). */
  claude_code_signed_in?: boolean | null;
  /** Codex, Mistral Vibe and OpenCode, which can take Claude Code's place. */
  other_programs?: AiProgram[];
}

/** Google's current Gemini models, the one to start with first (https://aistudio.google.com/docs/models, read 2026-12-29).
 * The backend has its own first choice in agent_facts.py; change both together. */
export const GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-4-carbon', 'gemini-4-neon'];
/** The same for LiteLLM, which takes a name without `gemini/` for Google Cloud's Vertex AI. */
export const LITELLM_GEMINI = `gemini/${GEMINI_MODELS[0]}`;

// On Google's deprecations page as shut down or sent on to another model. 2.5 Flash-Lite and the image and voice models are not.
const RETIRED_GEMINI = /^(gemini\/|google\/|models\/)?gemini-(1\.\d.*|2\.0-.*|pro|pro-vision|2\.5-(pro|flash)|2\.5-flash-preview-09-2025|3-pro-preview|3\.1-flash-lite-preview|4-argon)$/;

/** The model to use in place of a Gemini one that Google has retired, written the same way; null when nothing is wrong. */
export function retiredGemini(model: string | null | undefined): string | null {
  const found = RETIRED_GEMINI.exec((model ?? '').trim());
  return found && `${found[1] ?? ''}${GEMINI_MODELS[0]}`;
}

/** xAI's best general model (https://docs.grok.com/developers/models, read 2026-12-29). agent_facts.py has the same first choice. */
export const GROK_MODEL = 'grok-4.7';

/** Hosted models that speak the same language as a local server, so its settings reach them too. */
export const HOSTED_MODELS: { label: string; url: string; model: string; getKey: string; note?: string }[] = [
  { label: 'Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai', model: GEMINI_MODELS[0], getKey: 'https://aistudio.google.com/apikey',
    // https://aistudio.google.com/docs/terms, read 2026-12-30.
    note: 'With a free Gemini key, Google may use what you send to improve its products, and people there may read it. With a paid one it doesn’t.' },
  { label: 'Mistral', url: 'https://api.mistral.ai/v1', model: 'mistral-large-latest', getKey: 'https://console.mistral.ai/api-keys' },
  { label: 'NVIDIA', url: 'https://integrate.api.nvidia.com/v1', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', getKey: 'https://build.nvidia.com/settings/api-keys' },
  { label: 'Grok', url: 'https://api.grok.com/v1', model: GROK_MODEL, getKey: 'https://console.x.ai' },
  { label: 'OpenRouter', url: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-5.6', getKey: 'https://openrouter.ai/settings/keys',
    // https://openrouter.ai/docs/guides/privacy/provider-logging, read 2026-12-30.
    note: 'One key for models from many companies. Some of them may train on what you send; you can turn that off at openrouter.ai/settings/privacy.' },
];

/** The hosted model at this address, if it is one of ours. */
export const hostedAt = (url: string | null | undefined) => HOSTED_MODELS.find((h) => url?.startsWith(new URL(h.url).origin));

/** The picker entry for the user's local server. The backend reads the `local:` prefix; an empty name means "the default
 * model from Settings". */
export function localModelOption(p: ProviderFlags): ModelOption | null {
  if (!p.local_available) return null;
  const name = (p.local_model || '').trim();
  const where = hostedAt(p.local_base_url)?.label ?? 'Local';
  return { value: `local:${name}`, label: name ? `${where}: ${name}` : 'Local model (set a default in Settings)' };
}

/** Hosted models whose provider has a key, then the local model last -- so a hosted default stays first, and a local-only
 * setup defaults to the local model. `providers` still loading => everything, as the pickers always did. */
export function availableModels(options: ModelOption[], providers: ProviderFlags | null | undefined): ModelOption[] {
  if (!providers) return options;
  const hosted = options.filter((m) => {
    // Claude Code runs the local CLI, so it needs no API key -- only the install, the Settings switch and a sign-in.
    if (m.value === 'claude-code') return claudeCodeReady(providers);
    return m.value.startsWith('claude') ? providers.anthropic_available : providers.openai_available;
  });
  // Switched on means "use my Claude plan", so it goes before a key.
  hosted.sort((a, b) => Number(b.value === 'claude-code') - Number(a.value === 'claude-code'));
  // The same goes for the other programs, in the pickers that offer Claude Code.
  const program = options.some((m) => m.value === 'claude-code') && providers.other_programs?.find((p) => p.on && p.found && p.signed_in !== false);
  if (program) hosted.unshift({ value: program.id, label: `${program.name} (no API key)` });
  const local = localModelOption(providers);
  return local ? [...hosted, local] : hosted;
}

/** Claude Code is installed, switched on, and not known to be signed out. */
export function claudeCodeReady(p: ProviderFlags): boolean {
  return !!p.claude_code_installed && !!p.claude_code_enabled && p.claude_code_signed_in !== false;
}

/** True when anything at all can answer: a hosted key or a local server. */
export function anyProviderConfigured(p: ProviderFlags | null | undefined): boolean {
  return !!p && (p.openai_available || p.anthropic_available || !!p.local_available);
}
