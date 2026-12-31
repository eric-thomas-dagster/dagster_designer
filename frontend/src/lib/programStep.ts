/** Steps done by OpenAI's Codex, Mistral's Vibe or Hermes: what they may use. */
import { BEST_CLAUDE } from './claudeModels';
import { inRepository, NOWHERE } from './workPlace';

type Settings = Record<string, any>;

/** The first version of the library that has these steps, and TypeSafe in the ones that check and choose. */
export const PROGRAM_SINCE = '0.10.310';
/** And the first one that has Hermes. */
export const HERMES_SINCE = '0.10.344';
export const sinceOf = (steps: Settings[]) => (steps.some((s) => s.op === 'hermes') ? HERMES_SINCE : PROGRAM_SINCE);

export const PROGRAMS: Record<string, { app: string; yours: string; plan: string; key: string; signIn: string; keyFrom: string }> = {
  codex: { app: 'Codex', yours: 'Your ChatGPT', plan: 'ChatGPT', key: 'OPENAI_API_KEY', signIn: 'codex login', keyFrom: 'OpenAI' },
  vibe: { app: 'Mistral Vibe', yours: 'Your Vibe', plan: 'Vibe', key: 'MISTRAL_API_KEY', signIn: 'vibe --setup', keyFrom: 'Mistral' },
  hermes: { app: 'Hermes', yours: 'Your Hermes', plan: 'Hermes', key: '', signIn: 'hermes model', keyFrom: '' },
};
export const isProgram = (op: string) => op in PROGRAMS;

const WEB = ['web_search', 'web_fetch'];
const HERMES_WEB = 'web', HERMES_FILES = 'file', HERMES_COMMANDS = 'terminal';
const READ = ['read_file'];
const CHANGE = ['write_file', 'edit'];
const isOurs = (rule: string) => rule.includes('__');
const rulesOf = (s: Settings): string[] => (Array.isArray(s.allowed_tools) ? s.allowed_tools : s.op === 'vibe' ? READ : s.op === 'hermes' && !onServer(s) ? [HERMES_WEB] : []);

export const searchesWeb = (s: Settings) => (s.op === 'codex' ? !!s.web_search : s.op === 'hermes' ? rulesOf(s).includes(HERMES_WEB) : WEB.some((t) => rulesOf(s).includes(t)));
export const withSearch = (s: Settings, on: boolean): Settings =>
  (s.op === 'codex' ? { web_search: on } : s.op === 'hermes' ? withGroup(s, HERMES_WEB, on) : { allowed_tools: [...(on ? WEB : []), ...rulesOf(s).filter((r) => !WEB.includes(r))] });

/** Which Hermes does it: the one signed in here, one of its own with a key, or one on a server. */
export type HermesWay = 'plan' | 'key' | 'server';
const onServer = (s: Settings) => s.server_url_env_var !== undefined;
export const hermesWay = (s: Settings): HermesWay => (onServer(s) ? 'server' : s.api_key_env_var !== undefined || s.api_base_env_var !== undefined ? 'key' : 'plan');
const NO_KEY: Settings = { api_key_env_var: undefined, api_base_env_var: undefined, provider: undefined, model: undefined, mcp_servers: undefined, env_vars: undefined, repository_pull_requests: undefined };
/** The step with another Hermes, without what that one doesn't take. */
export function withHermes(s: Settings, way: HermesWay): Settings {
  if (way === hermesWay(s)) return {};
  const here = { server_url_env_var: undefined, server_key_env_var: undefined, ...(onServer(s) ? { allowed_tools: [HERMES_WEB] } : {}) };
  if (way === 'key') return { ...here, api_key_env_var: '', provider: 'anthropic', model: BEST_CLAUDE, use_own_settings: undefined };
  if (way === 'plan') return { ...NO_KEY, ...here, ...(onServer(s) ? {} : { allowed_tools: rulesOf(s).filter((r) => !isOurs(r)) }) };
  return { ...NO_KEY, ...NOWHERE, allowed_tools: undefined, setup_command: undefined, max_turns: undefined, use_own_settings: undefined, server_url_env_var: '', server_key_env_var: '' };
}
/** Who runs its model, by Hermes' name, and whose key that takes. */
export const HERMES_PROVIDERS: Record<string, { label: string; keyFrom: string; like: string }> = {
  anthropic: { label: 'Claude (Anthropic)', keyFrom: 'anthropic', like: BEST_CLAUDE },
  'openai-api': { label: 'OpenAI', keyFrom: 'openai', like: '' },
  gemini: { label: 'Google Gemini', keyFrom: 'gemini', like: '' },
  xai: { label: 'xAI Grok', keyFrom: 'xai', like: '' },
  deepseek: { label: 'DeepSeek', keyFrom: 'deepseek', like: '' },
  openrouter: { label: 'OpenRouter, for many others', keyFrom: 'openrouter', like: '' },
};
const withGroup = (s: Settings, group: string, on: boolean): Settings => ({ allowed_tools: [...(on ? [group] : []), ...rulesOf(s).filter((r) => r !== group)] });
export const runsCommandsIn = (s: Settings) => s.op === 'hermes' && rulesOf(s).includes(HERMES_COMMANDS);
export const withCommandsIn = (s: Settings, on: boolean) => withGroup(s, HERMES_COMMANDS, on);

export type Files = 'none' | 'read' | 'change';
export function filesOf(s: Settings): Files {
  if (s.op === 'codex') return s.file_access === 'change' ? 'change' : s.working_directory !== undefined || inRepository(s) ? 'read' : 'none';
  if (s.op === 'hermes') return rulesOf(s).includes(HERMES_FILES) ? 'change' : 'none';
  return CHANGE.some((t) => rulesOf(s).includes(t)) ? 'change' : rulesOf(s).includes('read_file') ? 'read' : 'none';
}
export function withFiles(s: Settings, may: Files): Settings {
  const folder: Settings = may === 'none' ? NOWHERE : inRepository(s) ? {} : { working_directory: s.working_directory ?? '' };
  if (s.op === 'codex') return { ...folder, file_access: may === 'change' ? 'change' : undefined };
  if (s.op === 'hermes') return { ...folder, ...withGroup(s, HERMES_FILES, may === 'change') }; // it can't be given files only to read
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
  // Only a Hermes with a key of its own takes tools of this project.
  const own = s.op === 'hermes' && next.mcp_servers?.length ? withHermes(s, 'key') : {};
  return { ...own, mcp_servers: next.mcp_servers?.length ? next.mcp_servers : undefined, allowed_tools: s.op === 'codex' && !rules.length ? undefined : rules };
}

// ── TypeSafe ──────────────────────────────────────────────────────

/** A model that answers fixed questions, with how sure it is, and can't write. */
export const TYPESAFE = 'typesafe/jev-latest';
export const byTypeSafe = (s: Settings) => /^typesafe\//.test(String(s.model ?? ''));
/** The steps it can do. */
export const CAN_TYPESAFE = ['classify', 'decide', 'verify'];
export const needsNewSteps = (steps: Settings[]) => steps.some((s) => isProgram(s.op) || byTypeSafe(s));
