/** What a task that was brought over still needs before it can do here what it did there. Follows the agent as it is changed. */
import type { ClaudeConnector, ToolServer } from '@/services/api';
import { commandsOf, environmentIn } from './agentEnvironment';
import type { Step } from './agentFlow';
import { usesTool } from './agentLookups';
import { chosenOf, inFolder, lookingOnly, usesWeb, withChosen, withWeb } from './claudeStep';
import { connectorFor, mergesIn, needsOf, writesTo } from './claudeTask';
import { lookerOf } from './doneBy';
import { filesOf, isProgram, searchesWeb, withSearch } from './programStep';
import { placeProblem } from './workPlace';

type Settings = Record<string, any>;

export interface Left {
  id: string;
  label: string;
  /** Done, still to do, or only something to know. */
  state: 'done' | 'todo' | 'know';
  text: string;
  /** What sets it up. */
  by?: { kind: 'account'; form: string; service: string; changes: boolean; chosen: string[] } | { kind: 'place' } | { kind: 'key'; name: string } | { kind: 'change'; words: string; change: Settings } | { kind: 'link'; words: string; url: string };
}

/** The sign-in or tool of this project that does for a service. */
const FORMS: Record<string, string> = { calendar: 'google_calendar_sign_in', drive: 'google_drive_sign_in', gmail: 'gmail_sign_in', notion: 'notion_sign_in', web: 'tavily_tool_server', github: 'github_server' };
/** The tools for what its instructions change there: never the ones that send or delete. */
const WRITES: Record<string, RegExp> = { gmail: /^(create|update)_draft$/i, calendar: /^(create|update)_event$/i };
/** Where a program comes from. */
const PROGRAMS: Record<string, string> = {
  uv: 'https://docs.astral.sh/uv/getting-started/installation/', uvx: 'https://docs.astral.sh/uv/getting-started/installation/', npm: 'https://nodejs.org/en/download', npx: 'https://nodejs.org/en/download',
  pnpm: 'https://pnpm.io/installation', docker: 'https://docs.docker.com/get-started/get-docker/', python: 'https://www.python.org/downloads/',
};
/** The programs its commands start, that somebody has to install. */
export const programsOf = (step: Settings): string[] => {
  const commands = step.op === 'claude_code' ? commandsOf(step) : environmentIn(step.system_prompt ?? '').commands;
  return commands === 'any' ? [] : [...new Set(commands.map((c) => c.split(' ')[0]).filter((p) => p in PROGRAMS))];
};

export function leftToSet(step: Step, { connectors, servers, keys, found, live }: {
  connectors?: ClaudeConnector[]; servers?: ToolServer[];
  keys?: { name: string; filled_in: boolean }[];
  /** Which programs are on this computer. */
  found?: Record<string, boolean>;
  live?: boolean;
}): Left[] {
  const prompt = String(step.system_prompt ?? '');
  const out: Left[] = [];
  const claude = step.op === 'claude_code', program = isProgram(step.op), works = claude || program;
  const own = claude && step.claude_token_env_var === undefined ? connectors : [];
  const ours = lookerOf(step);
  for (const need of needsOf(prompt)) {
    if (need.id === 'github' && works) continue; // that's where it works, below
    if (need.id === 'web' && step.server_url_env_var !== undefined) continue; // set on its server
    if (need.id === 'web' && works) {
      const on = claude ? usesWeb(step) : searchesWeb(step);
      out.push({ id: 'web', label: need.label, state: on ? 'done' : 'todo', text: on ? 'It may.' : 'Its instructions ask for it, and it may not.',
        ...(on ? {} : { by: { kind: 'change' as const, words: 'Allow it', change: claude ? withWeb(step, true) : withSearch(step, true) } }) });
      continue;
    }
    const c = connectorFor(need, own);
    if (c && chosenOf(step, c).length) {
      const has = chosenOf(step, c), more = writesTo(need.id, prompt) ? c.tools.filter((t) => WRITES[need.id].test(t) && !has.includes(t)) : [];
      const looks = more.length > 0 && !c.tools.some((t) => WRITES[need.id].test(t) && has.includes(t));
      out.push({ id: need.id, label: need.label, state: looks ? 'todo' : 'done', text: looks ? `As connected to your Claude. It may only look there, and its instructions ${need.id === 'gmail' ? 'write drafts' : 'change events'}.` : 'As connected to your Claude.',
        ...(looks ? { by: { kind: 'change' as const, words: need.id === 'gmail' ? 'Let it write drafts' : 'Let it change events', change: withChosen(step, c, [...has, ...more]) } } : {}) });
      continue;
    }
    const form = FORMS[need.id];
    if (!form) {
      out.push({ id: need.id, label: need.label, state: 'know', text: c ? 'It is connected to your Claude. Tick it below to let it post by itself, or add a step after it that posts its answer.' : 'Add a step after this one that posts its answer.',
        ...(c ? { by: { kind: 'change' as const, words: 'Let it post', change: withChosen(step, c, [...lookingOnly(c), ...c.tools.filter((t) => /send|post/i.test(t))]) } } : {}) });
      continue;
    }
    const have = (servers ?? []).filter((s) => (s.sign_in?.form ?? s.form) === form);
    const chosen = have.filter((s) => usesTool(ours, s.name)).map((s) => s.name);
    const changes = writesTo(need.id, prompt);
    out.push({ id: need.id, label: need.label, state: chosen.length ? 'done' : 'todo',
      text: chosen.length ? `It uses ${chosen.join(', ')}.` : c ? 'It is connected to your Claude, but this agent may not use it. Tick it below, or use an account of this project.' : need.id === 'web' || need.id === 'github' ? 'Connect it once with a key.' : have.length ? `Tick the account it may use${changes ? ', one that allows changes: its instructions make some' : ''}.` : `Sign in once${changes ? ', and allow changes: its instructions make some' : ''}.`,
      by: { kind: 'account', form, service: need.label, changes, chosen } });
  }
  if (works) {
    const files = claude ? inFolder(step) : filesOf(step);
    if (files !== 'none') {
      const wrong = placeProblem(step, 'it')?.replace('the folder "it" works in', 'the folder it works in').replace(/ "it" (works in|uses)/, ' it $1').replace(' for "it"', '');
      const merges = mergesIn(prompt), may = step.repository_pull_requests, needsMore = step.repository !== undefined && merges !== null && may !== 'merge' && may !== merges;
      const pulls = may === 'merge' ? ' It may open pull requests and merge its own.' : may === 'open' ? ' It may open pull requests.' : '';
      out.push({ id: 'place', label: step.repository !== undefined ? 'GitHub' : 'Its folder', state: wrong || needsMore ? 'todo' : 'done',
        text: wrong ?? (step.repository !== undefined ? `It works in ${step.repository}${step.repository_branch ? `, and saves only branch ${step.repository_branch}` : ''}.${pulls}${needsMore ? ` Its instructions ${merges === 'merge' ? 'open and merge' : 'open'} a pull request, which it may not do yet.` : ''}` : `It works in ${step.working_directory}.`),
        by: { kind: 'place' } });
    }
    for (const name of (step.env_vars ?? []) as string[]) {
      const there = keys?.find((k) => k.name === name)?.filled_in;
      out.push({ id: `key:${name}`, label: name, state: there || !keys ? 'done' : 'todo', text: there ? 'Saved in this project.' : !keys ? 'Looking…' : live ? 'Not saved on Dagster+ yet. Add it on the Connections page, under Saved keys.' : /^(GH|GITHUB)_TOKEN$/.test(name) && step.repository !== undefined ? 'Saving to its repository and pull requests work without this. Paste one only if it also works in other repositories, and otherwise take it away.' : 'Its instructions use this key. Claude doesn’t hand over the value, so paste it here.', by: { kind: 'key', name } });
    }
    for (const name of live ? [] : programsOf(step)) {
      if (found?.[name] === false) out.push({ id: `program:${name}`, label: name, state: 'todo', text: 'It runs this program, which isn’t on this computer.', by: { kind: 'link', words: 'How to install it', url: PROGRAMS[name] } });
      else if (found?.[name]) out.push({ id: `program:${name}`, label: name, state: 'done', text: 'On this computer. On Dagster+ it has to be there too.' });
    }
  }
  if (/\b(mobile push|push notifications?|PushNotification|draft \+ push)\b/i.test(prompt)) {
    out.push({ id: 'push', label: 'Messages on your phone', state: 'know', text: 'Only Claude’s own app has those. Under Alerts you can get a Slack message or an email when it’s done or fails.' });
  }
  const order = { todo: 0, done: 1, know: 2 };
  return out.sort((a, b) => order[a.state] - order[b.state]);
}
