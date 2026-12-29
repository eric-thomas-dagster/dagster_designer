/** A step done by the person's own Claude Code: what it may use, as rules in `allowed_tools`. */
import type { ClaudeConnector } from '@/services/api';
import { NOWHERE } from './workPlace';

type Settings = Record<string, any>;

/** The first version of the library that has the step. */
const STEP_SINCE = '0.10.307';
/** And the first one that can use another Claude account than the computer's own. */
const ACCOUNT_SINCE = '0.10.308';
/** And the first one that can start a task in Claude's own cloud. */
export const CLOUD_SINCE = '0.10.310';
export const claudeStepSince = (accountFolder?: string | null) => (accountFolder ? ACCOUNT_SINCE : STEP_SINCE);
export const WEB = ['WebSearch', 'WebFetch'];
const LOOK = ['Read', 'Glob', 'Grep'];
const CHANGE = ['Write', 'Edit'];
const GIT = ['Bash(git *)'];

/** The account's own connectors, unlike the tool servers of this project. */
const ACCOUNT = 'mcp__claude_ai_';
const rulesOf = (s: Settings): string[] => (Array.isArray(s.allowed_tools) ? s.allowed_tools : WEB);
const without = (rules: string[], gone: string[]) => rules.filter((r) => !gone.includes(r));

export const usesWeb = (s: Settings) => WEB.some((t) => rulesOf(s).includes(t));
export const withWeb = (s: Settings, on: boolean): Settings => ({ allowed_tools: [...(on ? WEB : []), ...without(rulesOf(s), WEB)] });

export type InFolder = 'none' | 'look' | 'change' | 'git';
export function inFolder(s: Settings): InFolder {
  const rules = rulesOf(s);
  if (GIT.some((t) => rules.includes(t))) return 'git';
  if (CHANGE.some((t) => rules.includes(t))) return 'change';
  return LOOK.some((t) => rules.includes(t)) ? 'look' : 'none';
}
export function withFolder(s: Settings, may: InFolder): Settings {
  const given = { none: [], look: LOOK, change: [...LOOK, ...CHANGE], git: [...LOOK, ...CHANGE, ...GIT] }[may];
  return { allowed_tools: [...without(rulesOf(s), [...LOOK, ...CHANGE, ...GIT]), ...given], ...(may === 'none' ? { ...NOWHERE, use_project_settings: undefined } : {}) };
}

/** Tools that only look, going by their names. */
export const looks = (tool: string) => /^(list|get|search|read|find|query|fetch|resolve|download|suggest)([_-]|$)/i.test(tool);
export const lookingOnly = (c: ClaudeConnector) => c.tools.filter(looks);

/** Which of a connector's tools it may use. */
export function chosenOf(s: Settings, c: ClaudeConnector): string[] {
  const rules = rulesOf(s);
  if (rules.includes(c.id) || rules.includes(`${c.id}__*`)) return c.tools;
  return c.tools.filter((t) => rules.includes(`${c.id}__${t}`));
}
export function withChosen(s: Settings, c: ClaudeConnector, tools: string[]): Settings {
  const others = rulesOf(s).filter((r) => r !== c.id && !r.startsWith(`${c.id}__`));
  return { allowed_tools: [...others, ...tools.map((t) => `${c.id}__${t}`)] };
}
/** Connectors it was given that Claude no longer reports. */
export const goneFrom = (s: Settings, known: ClaudeConnector[]): string[] =>
  [...new Set(rulesOf(s).filter((r) => r.startsWith(ACCOUNT)).map((r) => r.slice(5).split('__')[0]))]
    .filter((slug) => !known.some((c) => c.id === `mcp__${slug}`)).map((slug) => slug.slice('claude_ai_'.length).replace(/_/g, ' '));

const isOurs = (rule: string) => rule.startsWith('mcp__') && !rule.startsWith(ACCOUNT);
/** The part about this project's tools, the way the other steps write it down. */
export const asLooker = (s: Settings): Settings => {
  const ours = rulesOf(s).filter(isOurs).map((r) => r.slice(5));
  return { mcp_servers: s.mcp_servers ?? [], ...(ours.length ? { allowed_tools: ours } : {}) };
};
export function fromLooker(s: Settings, changed: Settings): Settings {
  const next = { ...asLooker(s), ...changed };
  return {
    mcp_servers: next.mcp_servers?.length ? next.mcp_servers : undefined,
    allowed_tools: [...rulesOf(s).filter((r) => !isOurs(r)), ...(next.allowed_tools ?? []).map((r: string) => `mcp__${r}`)],
  };
}
