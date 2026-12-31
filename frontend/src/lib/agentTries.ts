/** Earlier tries of an agent, so an instruction can be changed, compared and taken back. Kept in this browser only. */
import type { AgentTry } from '@/services/api';
import { readable, stepsOf } from './agentFlow';
import { looks } from './claudeStep';

type Settings = Record<string, any>;
export interface EarlierTry { at: string; steps: Settings[]; answers: AgentTry['steps']; ok: boolean }

const KEEP = 10;
const place = (projectId: string, a: Settings) => `dd-tries:${projectId}:${a.asset_name_prefix || 'new'}`;

export function earlierTries(projectId: string, a: Settings): EarlierTry[] {
  try {
    const kept = JSON.parse(localStorage.getItem(place(projectId, a)) ?? '[]');
    return Array.isArray(kept) ? kept.filter((t) => t && Array.isArray(t.steps) && t.answers) : [];
  } catch { return []; }
}

/** Newest first. When the browser has no room, fewer are kept. */
export function rememberTry(projectId: string, a: Settings, one: EarlierTry): EarlierTry[] {
  let all = [one, ...earlierTries(projectId, a).filter((t) => t.at !== one.at)].slice(0, KEEP);
  while (all.length) {
    try { localStorage.setItem(place(projectId, a), JSON.stringify(all)); return all; } catch { all = all.slice(0, -1); }
  }
  return all;
}

export const costOf = (answers: AgentTry['steps']) => Object.values(answers).reduce((sum, s) => sum + (s.cost ?? 0), 0);

const lines = (text: unknown) => String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);

/** The same settings with their names in one order, so that only what they say counts. */
export const sorted = (v: any): any => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
/** The lines that are in only one of these instructions. */
export function changedLines(then: unknown, now: unknown): { gone: string[]; added: string[] } {
  const was = lines(then as string), is = lines(now as string);
  return { gone: was.filter((l) => !is.includes(l)), added: is.filter((l) => !was.includes(l)) };
}
/** How these steps differ from the ones on screen, in a few words for each step. */
export function changesFrom(then: Settings[], now: Settings[]): string[] {
  const was = new Map(then.map((s) => [s.id, s]));
  const said = now.flatMap((s) => {
    const old = was.get(s.id);
    if (!old) return [`Without ${readable(s.id)}`];
    const told = lines(old.system_prompt), tell = lines(s.system_prompt);
    const { gone, added } = changedLines(old.system_prompt, s.system_prompt);
    const only = Math.max(gone.length, added.length); // one that is worded differently is one line
    const rest = (x: Settings) => { const { system_prompt: _told, description: _about, ...more } = x; return JSON.stringify(sorted(more)); };
    const parts = [only ? `${only} ${only === 1 ? 'line' : 'lines'} of the instructions` : told.join('\n') !== tell.join('\n') ? 'the order of the instructions' : '', rest(old) !== rest(s) ? 'other settings' : ''].filter(Boolean);
    return parts.length ? [`${readable(s.id)}: ${parts.join(' and ')}`] : [];
  });
  return [...said, ...then.filter((s) => !now.some((n) => n.id === s.id)).map((s) => `With ${readable(s.id)}`)];
}

const CHANGES = /^(Write|Edit|NotebookEdit|Bash)\b/;
/** In a repository it works on a copy that is thrown away after a try, so there it may change files and use git. */
const IN_A_COPY = /^(Write|Edit|NotebookEdit)$|^Bash\(git\b/;
const PROGRAM_CHANGES = ['write_file', 'edit'];
/** Tools with which a person's own Claude, Codex, Vibe or Hermes could change something: files, or what is connected to it. */
const changingIn = (s: Settings): string[] => {
  const rules: string[] = Array.isArray(s.allowed_tools) ? s.allowed_tools : [], copy = s.repository !== undefined;
  if (s.op === 'claude_code') return rules.filter((r) => (CHANGES.test(r) && !(copy && IN_A_COPY.test(r))) || (r.startsWith('mcp__claude_ai_') && !looks(r.split('__')[2] ?? '')));
  if (s.op === 'codex') return s.file_access === 'change' && !copy ? ['file_access'] : [];
  if (s.op === 'hermes') return s.server_url_env_var !== undefined ? [] : rules.filter((r) => r === 'terminal' || r === 'code_execution' || (r === 'file' && !copy));
  return s.op === 'vibe' && !copy ? rules.filter((r) => PROGRAM_CHANGES.includes(r)) : [];
};
export const changingTools = (a: Settings): string[] => stepsOf(a).flatMap(changingIn);
export const A_TRY = 'This is a try. The tools that write, send, save or change something are left out on purpose. Do the rest, and where you would use one of them, show in full what you would have written or changed.';
/** The same agent without them, to try it without changing anything. */
export function onlyLooking(a: Settings): Settings {
  if (!changingTools(a).length) return a;
  return { ...a, steps: stepsOf(a).map((s) => {
    const gone = changingIn(s);
    if (!gone.length) return s;
    const told = { ...s, system_prompt: `${s.system_prompt ?? ''}\n\n${A_TRY}`.trim() };
    return s.op === 'codex' ? { ...told, file_access: undefined } : { ...told, allowed_tools: s.allowed_tools.filter((r: string) => !gone.includes(r)) };
  }) };
}
