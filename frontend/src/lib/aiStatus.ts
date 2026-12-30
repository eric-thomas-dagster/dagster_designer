import type { AiProvidersStatus } from '@/services/api';

/** Claude Code is here and turned on, and only its sign-in is missing. */
export function claudeSignedOut(ai: Pick<AiProvidersStatus, 'claude_code_installed' | 'claude_code_enabled' | 'claude_code_signed_in'>): boolean {
  return !!ai.claude_code_installed && !!ai.claude_code_enabled && ai.claude_code_signed_in === false;
}
