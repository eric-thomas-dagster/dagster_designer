/** What happened in a project lately and what comes next, for the first page: one line for each thing that ran, not for each run. */
import type { PrimitiveItem, Run } from '@/services/api';
import { totalsOf, type AgentHistory } from './agentHistory';
import { cronTimes } from './cronTimes';
import { isGeneratedJobName, runName, scheduleName } from './runName';

const DAY = 86_400;
const FAILED = new Set(['FAILURE', 'FAILED']);
const GOING = new Set(['QUEUED', 'NOT_STARTED', 'STARTING', 'STARTED', 'MANAGED']);
/** Runs that only look after approvals. They say nothing about the project itself. */
export const UPKEEP = /_(pending_approvals|approval_resume)_job$/;

/** `at`: the last time it ran, in seconds. `going`: it runs right now. `agent`: its id, when it is one. */
export interface Happened { id: string; name: string; at: number; times: number; failed: number; lastFailed: boolean; going: boolean; runId: string; cost: number | null; agent?: string }
export interface AgentPlace { id: string; name: string; saves: string[]; order: string[] }

function inThatTime(runs: Run[], agents: AgentPlace[], history: Record<string, AgentHistory> | undefined, from: number): Happened[] {
  const out: Happened[] = [], by = new Map<string, Run[]>();
  const agentOf = (r: Run) => (r.assets?.length ? agents.find((a) => r.assets!.every((k) => a.saves.includes(k))) : undefined);
  for (const r of runs) {
    if ((r.start_time ?? 0) < from || UPKEEP.test(r.job_name ?? '') || r.status.toUpperCase().startsWith('CANCEL')) continue;
    const id = agentOf(r)?.id ?? `run:${isGeneratedJobName(r.job_name) && !r.assets?.length ? '' : runName(r)}`;
    by.set(id, [...(by.get(id) ?? []), r]);
  }
  for (const [id, all] of by) {
    const agent = agents.find((a) => a.id === id), last = all[0];
    out.push({
      id, name: agent?.name ?? (id.slice(4) || 'Selected steps'), at: last.start_time!, times: all.length, failed: all.filter((r) => FAILED.has(r.status.toUpperCase())).length,
      lastFailed: FAILED.has(last.status.toUpperCase()), going: GOING.has(last.status.toUpperCase()), runId: last.run_id, cost: null, ...(agent && { agent: agent.id }),
    });
  }
  // An agent's own history also knows runs that made other things too, and what they cost.
  for (const a of agents) {
    const own = (history?.[a.id]?.runs ?? []).filter((r) => r.at >= from);
    if (!own.length) continue;
    // After a yes it carries on in a run of its own. That is the same time, not another one.
    const started = a.order.length ? own.filter((r) => a.order[0] in r.steps || !r.ok) : own;
    let here = out.find((h) => h.agent === a.id);
    if (!here) {
      here = { id: a.id, name: a.name, at: own[0].at, times: Math.max(1, started.length), failed: own.filter((r) => !r.ok).length, lastFailed: !own[0].ok, going: false, runId: own[0].run_id, cost: null, agent: a.id };
      out.push(here);
    }
    if (!here.going && own[0].at >= here.at) Object.assign(here, { at: own[0].at, lastFailed: !own[0].ok, runId: own[0].run_id });
    here.times = Math.max(here.times, started.length);
    here.cost = totalsOf(own).cost;
  }
  return out.sort((a, b) => Number(b.going) - Number(a.going) || b.at - a.at);
}

/** The last day; when nothing ran then, the last week. `runs`: newest first. */
export function happened(runs: Run[], agents: AgentPlace[], history: Record<string, AgentHistory> | undefined, now: number): { days: 1 | 7; items: Happened[] } {
  const today = inThatTime(runs, agents, history, now - DAY);
  return today.length ? { days: 1, items: today } : { days: 7, items: inThatTime(runs, agents, history, now - 7 * DAY) };
}

const isOn = (x: PrimitiveItem) => ['RUNNING', 'STARTED', 'ON'].includes(String(x.status).toUpperCase());
/** The next time of each schedule that is on, within a week, the soonest first. */
export function comingUp(schedules: PrimitiveItem[], now: number): Array<{ name: string; at: number }> {
  return schedules.filter(isOn).flatMap((s) => {
    const cron = s.cron_schedule, zone = s.execution_timezone ?? s.timezone ?? s.attributes?.execution_timezone ?? s.attributes?.partition_timezone;
    const at = cron ? cronTimes(String(cron), zone, now + 1, now + 7 * DAY, 1)[0] : undefined;
    return at ? [{ name: scheduleName(s.name), at }] : [];
  }).sort((a, b) => a.at - b.at);
}

/** "Today at 7:00", "Tomorrow at 7:00", "Monday at 7:00", on this computer's clock. */
export function whenNext(at: number, now: number): string {
  const day = new Date(at * 1000), today = new Date(now * 1000);
  const days = Math.round((new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime() - new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) / (DAY * 1000));
  const name = days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : day.toLocaleDateString('en-US', { weekday: 'long' });
  return `${name} at ${day.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
}
