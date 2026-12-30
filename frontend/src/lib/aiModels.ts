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
  /** Codex and Mistral Vibe, which can take Claude Code's place. */
  other_programs?: AiProgram[];
}

/** Hosted models that speak the same language as a local server, so its settings reach them too. */
export const HOSTED_MODELS = [
  { label: 'Mistral', url: 'https://api.mistral.ai/v1', model: 'mistral-large-latest' },
  { label: 'NVIDIA', url: 'https://integrate.api.nvidia.com/v1', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b' },
];

/** The picker entry for the user's local server. The backend reads the `local:` prefix; an empty name means "the default
 * model from Settings". */
export function localModelOption(p: ProviderFlags): ModelOption | null {
  if (!p.local_available) return null;
  const name = (p.local_model || '').trim();
  const where = HOSTED_MODELS.find((h) => p.local_base_url?.startsWith(new URL(h.url).origin))?.label ?? 'Local';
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
  // The same goes for Codex and Vibe, in the pickers that offer Claude Code.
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
