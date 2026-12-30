/** A scheduled Claude task as an agent: what it needs, and what it becomes. */
import { environmentIn, withCommands } from './agentEnvironment';
import { inPlace } from './workPlace';
import type { ClaudeConnector, ClaudeTask } from '@/services/api';
import type { AgentStarter } from './agentStarters';
import { STEP_KINDS, toId, type Step } from './agentFlow';
import { withTicked } from './doneBy';
import { claudeFor } from './claudeModels';
import { lookingOnly, WEB, withChosen, withFolder } from './claudeStep';
import { isProgram, PROGRAMS, withSearch } from './programStep';
import { buildCron, whenOf, type When } from './quickSchedule';

export interface Need { id: string; label: string; how: string; ready: boolean }

const SIGN_IN = 'On the next page, sign in to it once.';
const SERVICES: (Need & { found: RegExp })[] = [
  { id: 'web', label: 'Search the web', found: /\b(web ?search|search the web|web fetch|look (it |this )?up online|browse the web|google it)\b|\bsearch and fetch\b/i, ready: true, how: 'On the next page, add Tavily. It needs a Tavily key.' },
  { id: 'github', label: 'GitHub', found: /\bgithub\b|\bpull requests?\b|\bcommit\b/i, ready: true, how: 'On the next page, connect GitHub with a token that can write to the repository.' },
  { id: 'notion', label: 'Notion', found: /\bnotion\b/i, ready: true, how: SIGN_IN },
  { id: 'slack', label: 'Slack', found: /\bslack\b/i, ready: true, how: 'Add a step after it that posts its answer in Slack.' },
  { id: 'calendar', label: 'Google Calendar', found: /\bcalendars?\b/i, ready: true, how: SIGN_IN },
  { id: 'drive', label: 'Google Drive', found: /\b(google drive|drive (search|connector|activity|url)|google docs?)\b/i, ready: true, how: SIGN_IN },
  { id: 'gmail', label: 'Gmail', found: /\bgmail\b|\binbox\b/i, ready: true, how: SIGN_IN },
];

/** What the task uses, going by its own words: Claude attaches every connector to every task, so that list says little. */
export const needsOf = (prompt: string): Need[] => SERVICES.filter((s) => s.found.test(prompt)).map(({ found: _, ...need }) => need);

/** Whether it opens pull requests, or also merges them, going by its own words. */
export const mergesIn = (said: string): 'open' | 'merge' | null => {
  const prompt = said.replace(/\b(do not|don['’]t|never) (open|merge)\b/gi, '');
  return !/\bpull requests?\b|\bPRs?\b/.test(prompt) ? null : /\bmerge\b[^.\n]{0,40}\b(it|PR|pull request|to main|into main)\b/i.test(prompt) ? 'merge' : /\bopen(s|ing)? (a |an |the )?(PR|pull request)\b/i.test(prompt) ? 'open' : null;
};

/** Whether it changes things in a service, and doesn't only look. */
export const writesTo = (id: string, prompt: string): boolean =>
  (id === 'gmail' ? /\bdrafts?\b/i.test(prompt) : id === 'calendar' && /\b(creat|add|delet|remov|updat|block|sync|mov)\w*\b[^.\n]{0,60}\b(events?|calendars?|invites?|appointments?|blocks?)\b/i.test(prompt));

/** Who does the work: the person's own Claude on this computer, the task as it is in Claude's cloud, or an agent of this project with its own keys. */
export type Way = 'claude' | 'cloud' | 'codex' | 'vibe' | 'dagster';

/** Where a scheduled task comes from. */
export type From = 'claude' | 'chatgpt' | 'gemini' | 'vibe';

const CONNECTED: Record<string, RegExp> = { calendar: /^google calendar$/i, drive: /^google drive$/i, gmail: /^gmail$/i, notion: /^notion$/i, slack: /^slack$/i };
/** The person's connector for a need, when it's signed in. */
export const connectorFor = (need: Need, connectors: ClaudeConnector[] = []) => connectors.find((c) => c.state === 'ready' && CONNECTED[need.id]?.test(c.name));

/** What Claude may use for it: the connectors it names, only for looking, and drafts when it writes those. The rest is the person's choice. */
export function givenTo(prompt: string, connectors: ClaudeConnector[] = [], folder?: string | null, repository?: string | null): Record<string, any> {
  const needs = needsOf(prompt);
  let step: Record<string, any> = { allowed_tools: needs.some((n) => n.id === 'web') ? [...WEB] : [] };
  for (const need of needs) {
    const c = connectorFor(need, connectors);
    if (!c) continue;
    const drafts = need.id === 'gmail' && /\bdrafts?\b/i.test(prompt) ? c.tools.filter((t) => t === 'create_draft') : [];
    step = { ...step, ...withChosen(step, c, [...lookingOnly(c), ...drafts]) };
  }
  // It has to be told which folder or repository: until then the step says so.
  const git = needs.some((n) => n.id === 'github');
  // In Claude it follows the CLAUDE.md of the repository it works in, so here too.
  const pulls = mergesIn(prompt);
  const place = folder ? { working_directory: folder } : repository || pulls ? { ...inPlace('github'), repository: repository ?? '', ...(pulls ? { repository_pull_requests: pulls } : {}) } : {};
  if (git || folder || repository) step = { ...step, ...withFolder(step, git ? 'git' : 'change'), use_project_settings: true, ...place };
  const { keys, commands } = environmentIn(prompt);
  // Something that runs commands should see the keys it names, and no others.
  return commands.length ? { ...step, ...withCommands(step, commands), env_vars: keys, timeout_seconds: 7200 } : step;
}

/** A task that names no service only needs a model; the step that looks things up refuses to run without a tool. */
const withoutTools = (needs: Need[], step: Step): Step => (needs.length ? step : withTicked(step, {}));

/** When it ran in Claude, as the choices of the schedule form. */
export const whenItRan = (task: ClaudeTask | null): When | null => (task?.schedule ? whenOf(task.schedule) : null);

/** Whether it runs at most once a day: at one minute of one hour. */
export const onceADay = (when: When) => /^\d+ \d+ /.test(buildCron(when));

/**
 * Split by day, today included, so every day keeps its own result and can be done again. The day is also how the agent knows
 * the date. The same on the schedule, or the project doesn't load.
 */
const byDay = (timezone: string, today: string) => ({ partition_type: 'daily', partition_start: today, partition_timezone: timezone, partition_end_offset: 1 });

export function agentFrom({ name, prompt, daily, when, timezone, scheduled, today, way = 'dagster', connectors, folder, account, cloudId, repository, model }: {
  /** The Claude model it should run on. */ model?: string | null;
  name: string; prompt: string; daily: boolean; when: When; timezone: string; scheduled: boolean; /** YYYY-MM-DD */ today: string; way?: Way; connectors?: ClaudeConnector[]; /** The folder it worked in. */ folder?: string | null; /** The folder of another Claude account than the computer's own. */ account?: string; /** The task in Claude's cloud. */ cloudId?: string | null; /** The GitHub repository it worked in. */ repository?: string | null;
}): AgentStarter {
  const split = daily ? byDay(timezone, today) : {};
  return {
    id: 'claude_task', title: name.trim(), name: toId(name) || 'claude_task',
    description: isProgram(way) ? `Your task from ${way === 'codex' ? 'ChatGPT' : 'Vibe'}, word for word. Dagster starts ${PROGRAMS[way].app} and keeps the answer. Look over what it may use, then try it.` : way === 'cloud' ? 'Your task stays in Claude’s cloud, and Dagster starts it. Save its start token, and say where it saves its result.' : way === 'claude' ? 'Your task from Claude, word for word. Dagster starts your Claude and keeps the answer. Look over what it may use, then try it.' : 'Your task, word for word. Give it the tools it needs, then try it.',
    schedule: scheduled ? { cron_expression: buildCron(when), execution_timezone: timezone, default_status: 'STOPPED', ...split } : undefined,
    settings: {
      // Only the date: "do the run for today" made a task about tomorrow look at today.
      source: { kind: 'literal', text: !daily ? 'Do this run now.' : way !== 'dagster' ? 'Today is {partition_key}.' : 'Today is {partition_key}. Follow your instructions.' },
      ...split,
      outputs: { assets: ['answer'] },
      steps: isProgram(way) ? [{ id: 'answer', op: way, description: STEP_KINDS[way].help, source: 'source', system_prompt: prompt, ...withSearch({ op: way, allowed_tools: [] }, needsOf(prompt).some((n) => n.id === 'web')) }] : way === 'cloud' ? [{ id: 'answer', op: 'claude_cloud_task', description: STEP_KINDS.claude_cloud_task.help, source: 'source', task_id: cloudId ?? '', token_env_var: '' }] : way === 'claude' ? [{ id: 'answer', op: 'claude_code', model: claudeFor(model), description: STEP_KINDS.claude_code.help, source: 'source', system_prompt: prompt, ...givenTo(prompt, connectors, folder, repository), ...(account ? { claude_account_folder: account } : {}) }] : [withoutTools(needsOf(prompt), {
        id: 'answer', op: 'tool_use_loop', description: STEP_KINDS.tool_use_loop.help, model: '', source: 'source', mcp_servers: [], system_prompt: prompt,
        // A task like this takes many lookups and may write a long document.
        max_iterations: 60, max_tokens: 16000, prompt_caching: true,
      })],
    },
  };
}
