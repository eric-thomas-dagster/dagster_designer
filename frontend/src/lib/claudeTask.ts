/** A scheduled Claude task as an agent: what it needs, and what it becomes. */
import type { ClaudeTask } from '@/services/api';
import type { AgentStarter } from './agentStarters';
import { STEP_KINDS, toId } from './agentFlow';
import { buildCron, whenOf, type When } from './quickSchedule';

export interface Need { id: string; label: string; how: string; ready: boolean }

const NOT_YET = 'Designer can’t give an agent this one yet. Without it, the parts that use it won’t work.';
const SERVICES: (Need & { found: RegExp })[] = [
  { id: 'web', label: 'Search the web', found: /\b(web ?search|search the web|web fetch|look (it |this )?up online|browse the web|google it)\b|\bsearch and fetch\b/i, ready: true, how: 'Add Tavily under its tools. It needs a Tavily key.' },
  { id: 'github', label: 'GitHub', found: /\bgithub\b|\bpull requests?\b|\bcommit\b/i, ready: true, how: 'Add GitHub under its tools, with a token that can write to the repository.' },
  { id: 'notion', label: 'Notion', found: /\bnotion\b/i, ready: true, how: 'Add Notion under its tools and sign in.' },
  { id: 'slack', label: 'Slack', found: /\bslack\b/i, ready: true, how: 'Add a step after it that posts its answer in Slack.' },
  { id: 'calendar', label: 'Google Calendar', found: /\bcalendars?\b/i, ready: false, how: NOT_YET },
  { id: 'drive', label: 'Google Drive', found: /\b(google drive|drive (search|connector|activity|url)|google docs?)\b/i, ready: false, how: NOT_YET },
  { id: 'gmail', label: 'Gmail', found: /\bgmail\b|\binbox\b/i, ready: false, how: NOT_YET },
];

/** What the task uses, going by its own words: Claude attaches every connector to every task, so that list says little. */
export const needsOf = (prompt: string): Need[] => SERVICES.filter((s) => s.found.test(prompt)).map(({ found: _, ...need }) => need);

/** When it ran in Claude, as the choices of the schedule form. */
export const whenItRan = (task: ClaudeTask | null): When | null => (task?.schedule ? whenOf(task.schedule) : null);

/** Whether it runs at most once a day: at one minute of one hour. */
export const onceADay = (when: When) => /^\d+ \d+ /.test(buildCron(when));

/**
 * Split by day, today included, so every day keeps its own result and can be done again. The day is also how the agent knows
 * the date. The same on the schedule, or the project doesn't load.
 */
const byDay = (timezone: string, today: string) => ({ partition_type: 'daily', partition_start: today, partition_timezone: timezone, partition_end_offset: 1 });

export function agentFrom({ name, prompt, daily, when, timezone, scheduled, today }: {
  name: string; prompt: string; daily: boolean; when: When; timezone: string; scheduled: boolean; /** YYYY-MM-DD */ today: string;
}): AgentStarter {
  const split = daily ? byDay(timezone, today) : {};
  return {
    id: 'claude_task', title: name.trim(), name: toId(name) || 'claude_task',
    description: 'Your task from Claude, word for word. Give it the tools it needs, then try it.',
    schedule: scheduled ? { cron_expression: buildCron(when), execution_timezone: timezone, default_status: 'STOPPED', ...split } : undefined,
    settings: {
      source: { kind: 'literal', text: daily ? 'Today is {partition_key}. Do the run for today.' : 'Do this run now.' },
      ...split,
      outputs: { assets: ['answer'] },
      steps: [{
        id: 'answer', op: 'tool_use_loop', description: STEP_KINDS.tool_use_loop.help, model: '', source: 'source', mcp_servers: [], system_prompt: prompt,
        // A task like this takes many lookups and may write a long document.
        max_iterations: 60, max_tokens: 16000, prompt_caching: true,
      }],
    },
  };
}
