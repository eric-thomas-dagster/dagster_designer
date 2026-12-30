import type { AiProgram, AiProvidersStatus } from '@/services/api';

/** An AI program on this computer that Designer can use without an API key. At most one is on. */
export interface Program { id: 'claude' | AiProgram['id']; name: string; found: boolean; on: boolean; signedIn: boolean | null; onlyFree?: boolean }

type Flags = Partial<Pick<AiProvidersStatus, 'claude_code_installed' | 'claude_code_enabled' | 'claude_code_signed_in' | 'other_programs'>>;

/** Whose plan each one uses. */
export const PLAN_OF: Record<Program['id'], string> = { claude: 'your Claude plan', codex: 'your ChatGPT plan', vibe: 'your Mistral plan', opencode: 'the model you chose in it', agy: 'your Google plan', pi: 'the model you chose in it' };

/** Those that sign in from a terminal, and how. */
export const TERMINAL_SIGN_IN: Partial<Record<Program['id'], string>> = { vibe: 'vibe --setup', opencode: 'opencode auth login', pi: 'pi' };
/** What to type there after that. */
export const THEN_TYPE: Partial<Record<Program['id'], string>> = { pi: '/login' };

export function programsOf(ai: Flags): Program[] {
  return [
    { id: 'claude', name: 'Claude Code', found: !!ai.claude_code_installed, on: !!ai.claude_code_enabled, signedIn: ai.claude_code_signed_in ?? null },
    ...(ai.other_programs ?? []).map((p): Program => ({ id: p.id, name: p.name, found: p.found, on: p.on, signedIn: p.signed_in, onlyFree: p.only_free })),
  ];
}

/** The chosen one, when only its sign-in is missing. */
export const signedOutProgram = (ai: Flags | null | undefined) => (ai ? programsOf(ai).find((p) => p.found && p.on && p.signedIn === false) : undefined);

/** The one to suggest when none is on: one known to be signed in, else one that may be. */
export function bestProgram(ai: Flags): Program | undefined {
  const here = programsOf(ai).filter((p) => p.found);
  return here.find((p) => p.signedIn) ?? here.find((p) => p.signedIn === null) ?? here[0];
}

/** The model a picker sends for a program, and back. */
export const isProgramModel = (model: string) => ['claude-code', 'codex', 'vibe', 'opencode', 'agy', 'pi'].includes(model);
export const programName = (model: string) => ({ codex: 'Codex', vibe: 'Mistral Vibe', opencode: 'OpenCode', agy: 'Antigravity', pi: 'Pi' })[model] ?? 'Claude Code';

const ONLY_FREE = 'Signed in, but only with free models. Designer leaves those off, because some train on what you send.';

/** What to say where AI is off: what is here already, and what it takes. */
export function setupText(ai: Flags): { title: string; text: string } {
  const out = signedOutProgram(ai);
  if (out?.onlyFree) return { title: `Connect a provider to ${out.name}`, text: `${out.name}: ${ONLY_FREE[0].toLowerCase()}${ONLY_FREE.slice(1)}` };
  if (out) return { title: `Sign in to ${out.name}`, text: `${out.name} is on, but not signed in on this computer yet.` };
  const best = bestProgram(ai);
  if (!best) return { title: 'Set up AI', text: 'Set up an AI first: Claude Code or another AI program, an OpenAI or Anthropic key, or a model on this computer.' };
  return { title: 'Turn on AI', text: `${best.name} is on this computer, so AI can use it. No key needed.` };
}

/** Where a program stands, in one line. */
export function programState(p: AiProgram): { ready: boolean; text: string } {
  if (!p.found) return { ready: false, text: 'Not on this computer.' };
  if (p.only_free) return { ready: false, text: ONLY_FREE };
  if (p.signed_in === false) return { ready: false, text: 'Found, not signed in yet.' };
  // Vibe can keep its sign-in where only a real question shows it.
  if (p.signed_in == null) return { ready: p.on, text: p.on ? 'On.' : `Found. If you haven’t signed in yet, run ${TERMINAL_SIGN_IN[p.id] ?? (p.id === 'agy' ? 'agy login' : 'codex login')} in a terminal${THEN_TYPE[p.id] ? ` and type ${THEN_TYPE[p.id]}` : ''} first.` };
  return { ready: true, text: p.on ? 'Signed in and on.' : 'Signed in. Switch it on to use it.' };
}
