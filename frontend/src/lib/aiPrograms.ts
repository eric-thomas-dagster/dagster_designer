import type { AiProgram } from '@/services/api';

/** Whose plan each one uses. */
export const PLAN_OF: Record<AiProgram['id'], string> = { codex: 'your ChatGPT plan', vibe: 'your Mistral plan' };

/** Where a program stands, in one line. */
export function programState(p: AiProgram): { ready: boolean; text: string } {
  if (!p.found) return { ready: false, text: 'Not on this computer.' };
  if (p.signed_in === false) return { ready: false, text: p.id === 'vibe' ? 'Not signed in yet. Run vibe --setup in a terminal, then come back.' : 'Found, not signed in yet.' };
  // Vibe can keep its sign-in where only a real question shows it.
  if (p.signed_in == null) return { ready: p.on, text: p.on ? 'On.' : `Found. If you haven’t signed in yet, run ${p.id === 'vibe' ? 'vibe --setup' : 'codex login'} in a terminal first.` };
  return { ready: true, text: p.on ? 'Signed in and on.' : 'Signed in. Switch it on to use it.' };
}
