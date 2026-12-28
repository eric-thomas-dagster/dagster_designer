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

/** How these steps differ from the ones on screen, in a few words for each step. */
export function changesFrom(then: Settings[], now: Settings[]): string[] {
  const was = new Map(then.map((s) => [s.id, s]));
  const said = now.flatMap((s) => {
    const old = was.get(s.id);
    if (!old) return [`Without ${readable(s.id)}`];
    const told = lines(old.system_prompt), tell = lines(s.system_prompt);
    const only = told.filter((l) => !tell.includes(l)).length + tell.filter((l) => !told.includes(l)).length;
    const rest = (x: Settings) => { const { system_prompt: _told, description: _about, ...more } = x; return JSON.stringify(more, Object.keys(more).sort()); };
    const parts = [only ? `${only} ${only === 1 ? 'line' : 'lines'} of the instructions` : told.join('\n') !== tell.join('\n') ? 'the order of the instructions' : '', rest(old) !== rest(s) ? 'other settings' : ''].filter(Boolean);
    return parts.length ? [`${readable(s.id)}: ${parts.join(' and ')}`] : [];
  });
  return [...said, ...then.filter((s) => !now.some((n) => n.id === s.id)).map((s) => `With ${readable(s.id)}`)];
}

const CHANGES = /^(Write|Edit|NotebookEdit|Bash)\b/;
/** Tools with which the person's own Claude could change something: files, or what is connected to it. */
export function changingTools(a: Settings): string[] {
  return stepsOf(a).filter((s) => s.op === 'claude_code').flatMap((s) => (Array.isArray(s.allowed_tools) ? s.allowed_tools : []))
    .filter((r: string) => CHANGES.test(r) || (r.startsWith('mcp__claude_ai_') && !looks(r.split('__')[2] ?? '')));
}
const A_TRY = 'This is a try. The tools that write, send, save or change something are left out on purpose. Do the rest, and where you would use one of them, show in full what you would have written or changed.';
/** The same agent without them, to try it without changing anything. */
export function onlyLooking(a: Settings): Settings {
  const gone = new Set(changingTools(a));
  return gone.size ? { ...a, steps: stepsOf(a).map((s) => (s.op === 'claude_code' && s.allowed_tools?.some((r: string) => gone.has(r)) ? { ...s, system_prompt: `${s.system_prompt ?? ''}\n\n${A_TRY}`.trim(), allowed_tools: s.allowed_tools.filter((r: string) => !gone.has(r)) } : s)) } : a;
}
