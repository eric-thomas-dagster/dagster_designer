/** Steps done by OpenAI's Codex or Mistral's Vibe on this computer: what they may use. */
import { inRepository, NOWHERE } from './workPlace';

type Settings = Record<string, any>;

/** The first version of the library that has these steps, and TypeSafe in the ones that check and choose. */
export const PROGRAM_SINCE = '0.10.310';

export const PROGRAMS: Record<string, { app: string; yours: string; plan: string; key: string; signIn: string; keyFrom: string }> = {
  codex: { app: 'Codex', yours: 'Your ChatGPT', plan: 'ChatGPT', key: 'OPENAI_API_KEY', signIn: 'codex login', keyFrom: 'OpenAI' },
  vibe: { app: 'Mistral Vibe', yours: 'Your Vibe', plan: 'Vibe', key: 'MISTRAL_API_KEY', signIn: 'vibe --setup', keyFrom: 'Mistral' },
};
export const isProgram = (op: string) => op in PROGRAMS;

const WEB = ['web_search', 'web_fetch'];
const READ = ['read_file'];
const CHANGE = ['write_file', 'edit'];
const isOurs = (rule: string) => rule.includes('__');
const rulesOf = (s: Settings): string[] => (Array.isArray(s.allowed_tools) ? s.allowed_tools : s.op === 'vibe' ? READ : []);

export const searchesWeb = (s: Settings) => (s.op === 'codex' ? !!s.web_search : WEB.some((t) => rulesOf(s).includes(t)));
export const withSearch = (s: Settings, on: boolean): Settings =>
  (s.op === 'codex' ? { web_search: on } : { allowed_tools: [...(on ? WEB : []), ...rulesOf(s).filter((r) => !WEB.includes(r))] });

export type Files = 'none' | 'read' | 'change';
export function filesOf(s: Settings): Files {
  if (s.op === 'codex') return s.file_access === 'change' ? 'change' : s.working_directory !== undefined || inRepository(s) ? 'read' : 'none';
  return CHANGE.some((t) => rulesOf(s).includes(t)) ? 'change' : rulesOf(s).includes('read_file') ? 'read' : 'none';
}
export function withFiles(s: Settings, may: Files): Settings {
  const folder: Settings = may === 'none' ? NOWHERE : inRepository(s) ? {} : { working_directory: s.working_directory ?? '' };
  if (s.op === 'codex') return { ...folder, file_access: may === 'change' ? 'change' : undefined };
  return { ...folder, allowed_tools: [...rulesOf(s).filter((r) => ![...READ, ...CHANGE].includes(r)), ...(may === 'none' ? [] : may === 'read' ? READ : [...READ, ...CHANGE])] };
}

/** The part about this project's tools, the way the other steps write it down. */
export const toolsOf = (s: Settings): Settings => {
  const ours = rulesOf(s).filter(isOurs);
  return { mcp_servers: s.mcp_servers ?? [], ...(ours.length ? { allowed_tools: ours } : {}) };
};
export function withTools(s: Settings, changed: Settings): Settings {
  const next = { ...toolsOf(s), ...changed };
  const rules = [...rulesOf(s).filter((r) => !isOurs(r)), ...(next.allowed_tools ?? [])];
  return { mcp_servers: next.mcp_servers?.length ? next.mcp_servers : undefined, allowed_tools: s.op === 'codex' && !rules.length ? undefined : rules };
}

// ── TypeSafe ──────────────────────────────────────────────────────

/** A model that answers fixed questions, with how sure it is, and can't write. */
export const TYPESAFE = 'typesafe/jev-latest';
export const byTypeSafe = (s: Settings) => /^typesafe\//.test(String(s.model ?? ''));
/** The steps it can do. */
export const CAN_TYPESAFE = ['classify', 'decide', 'verify'];
export const needsNewSteps = (steps: Settings[]) => steps.some((s) => isProgram(s.op) || byTypeSafe(s));
