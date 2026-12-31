/** What needs a look in a project, and what could be better: gathered from its runs, checks, schedules, triggers and agents. */
import type { Automation, PrimitiveItem, Run } from '@/services/api';
import { readable } from './agentFlow';
import { money, totalsOf, waysToSpendLess, within, type AgentHistory } from './agentHistory';
import { howLong, judge } from './lateData';
import { isGeneratedJobName, runName } from './runName';
import { stepTitle } from './stepTitle';

/** `now`: something is wrong. `look`: it may be. `idea`: it works, and could be better. */
export type Level = 'now' | 'look' | 'idea';
export type Go =
  | { to: 'run'; runId: string } | { to: 'runs' } | { to: 'check'; asset: string; check: string } | { to: 'checks' }
  | { to: 'late' } | { to: 'schedules' } | { to: 'agent'; agent: string } | { to: 'agents' } | { to: 'catalog' } | { to: 'drafts' };
/** `id` stays the same while the matter does, so one that was hidden stays hidden. `more`: names it is about. */
export interface Insight { id: string; level: Level; about: 'runs' | 'late' | 'checks' | 'schedules' | 'agents' | 'catalog' | 'drafts'; title: string; text: string; more?: string[]; go: Go; label: string }

const DAY = 86_400;
const FAILED = new Set(['FAILURE', 'FAILED']);
const OVER = new Set([...FAILED, 'SUCCESS']);
const EACH = 3;  // More than these of a kind are told together.
const some = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const ago = (at: number, now: number) => (now - at < 60 ? 'just now' : `${howLong(now - at)} ago`);

const when = (what: string, r: Run, now: number) => (r.start_time ? `${what} ${ago(r.start_time, now)}. ` : '');

/** `runs`: newest first. */
export function fromRuns(runs: Run[], now: number): Insight[] {
  const by = new Map<string, Run[]>();
  for (const r of runs) if (OVER.has(r.status.toUpperCase())) {
    const unnamed = isGeneratedJobName(r.job_name) && !r.assets?.length;
    const name = unnamed ? '' : runName(r);
    by.set(name, [...(by.get(name) ?? []), r]);
  }
  const out: Insight[] = [], rest: string[] = [];
  const broken = [...by].filter(([name, all]) => name && FAILED.has(all[0].status.toUpperCase()));
  for (const [name, all] of broken) {
    const works = all.findIndex((r) => !FAILED.has(r.status.toUpperCase()));
    const times = works < 0 ? all.length : works;
    if (out.length >= EACH) { rest.push(name); continue; }
    out.push({
      id: `run:${name}`, level: 'now', about: 'runs', title: `${readable(name)} failed ${times === 1 ? 'the last time it ran' : `the last ${times} times it ran`}`,
      text: `${when('Last tried', all[0], now)}${works > 0 ? when('It last worked', all[works], now) : ''}Its page can explain what happened, and look for a fix.`, go: { to: 'run', runId: all[0].run_id }, label: 'See the run',
    });
  }
  if (rest.length) out.push({ id: `runs:${rest.length}`, level: 'now', about: 'runs', title: `${rest.length} more ${rest.length === 1 ? 'pipeline' : 'pipelines'} failed the last time ${rest.length === 1 ? 'it' : 'they'} ran`, text: '', more: rest.map(readable), go: { to: 'runs' }, label: 'See the runs' });
  const loose = (by.get('') ?? []).filter((r) => FAILED.has(r.status.toUpperCase()) && (r.start_time ?? 0) > now - 7 * DAY);
  if (loose.length) out.push({ id: `loose:${loose[0].run_id}`, level: 'look', about: 'runs', title: `${some(loose.length, 'run')} of selected steps failed in the last 7 days`, text: when('The last one', loose[0], now).trim(), go: { to: 'run', runId: loose[0].run_id }, label: 'See the last one' });
  return out;
}

export interface CheckRow { label: string; target_asset_keys: string[]; last_status: string | null; last_run_at: string | null }
export function fromChecks(checks: CheckRow[], now: number): Insight[] {
  const said = (c: CheckRow) => (c.last_status ?? '').toUpperCase();
  const when = (c: CheckRow) => { const at = c.last_run_at ? Date.parse(c.last_run_at) / 1000 : NaN; return Number.isNaN(at) ? '' : ` Last checked ${ago(at, now)}.`; };
  const out: Insight[] = [];
  const told = (all: CheckRow[], what: string, together: string, text: string) => {
    const newest = [...all].sort((a, b) => (b.last_run_at ?? '').localeCompare(a.last_run_at ?? ''));
    if (all.length > EACH) out.push({ id: `${what}:${all.length}`, level: 'now', about: 'checks', title: `${all.length} checks ${together}`, text, more: newest.map((c) => `${readable(c.label)} on ${stepTitle(c.target_asset_keys[0])}`), go: { to: 'checks' }, label: 'See the checks' });
    else for (const c of newest) out.push({ id: `${what}:${c.target_asset_keys[0]}:${c.label}`, level: 'now', about: 'checks', title: `${readable(c.label)} ${together}, on ${stepTitle(c.target_asset_keys[0])}`, text: `${text}${when(c)}`, go: { to: 'check', asset: c.target_asset_keys[0], check: c.label }, label: 'See the check' });
  };
  told(checks.filter((c) => ['FAILED', 'FAIL', 'FAILING'].includes(said(c))), 'notpassed', 'didn’t pass', 'The check ran, and the data isn’t as it should be.');
  told(checks.filter((c) => ['EXECUTION_FAILED', 'ERROR'].includes(said(c))), 'couldnotrun', 'couldn’t run', 'So nobody knows whether the data is right.');
  const never = checks.filter((c) => !c.last_status || ['NEVER_RUN', 'NONE'].includes(said(c)));
  if (never.length) out.push({ id: 'neverchecked', level: 'look', about: 'checks', title: `${some(never.length, 'check has', 'checks have')} never run`, text: never.length === 1 ? 'Until it does, it doesn’t tell you anything.' : 'Until they do, they don’t tell you anything.', more: never.map((c) => `${readable(c.label)} on ${stepTitle(c.target_asset_keys[0])}`), go: { to: 'checks' }, label: 'See the checks' });
  return out;
}

/** A project nothing has run in yet: one thing to do, said before anything that follows from it. */
export function neverRun(steps: number, runs: Run[], made: Record<string, unknown>): boolean {
  return steps > 0 && !runs.length && !Object.keys(made).length;
}

const isOn = (x: PrimitiveItem) => ['RUNNING', 'STARTED', 'ON'].includes(String(x.status).toUpperCase());
/** What a project's files say about its schedules and triggers, with whether Dagster has each one on: only Dagster knows. */
export function asDagsterSays(kind: Automation['kind'], items: PrimitiveItem[], live: Automation[]): PrimitiveItem[] {
  return items.map((i) => {
    const a = live.find((x) => x.kind === kind && x.name === i.name);
    return a ? { ...i, status: a.on ? 'RUNNING' : 'STOPPED', cron_schedule: a.cron ?? i.cron_schedule, execution_timezone: a.timezone ?? i.execution_timezone } : i;
  });
}

/** On this computer nothing starts by itself while the project's Dagster is off, whatever its switches say. */
export function dagsterOff(schedules: PrimitiveItem[], sensors: PrimitiveItem[]): Insight[] {
  if (!schedules.length && !sensors.length) return [];
  const what = !sensors.length ? 'Schedules' : !schedules.length ? 'Triggers' : 'Schedules and triggers';
  return [{ id: 'dagsteroff', level: 'look', about: 'schedules', title: 'Nothing starts by itself right now', text: `${what} on this computer only work while the project’s Dagster is running. On Dagster+ they always do.`, go: { to: 'schedules' }, label: 'See the schedules' }];
}

/** Late data and what should have started it, since one often explains the other. */
export function fromSchedules(schedules: PrimitiveItem[], sensors: PrimitiveItem[], rules: PrimitiveItem[], now: number): Insight[] {
  const out: Insight[] = [];
  const judged = rules.map((r) => judge(r, now));
  const late = judged.filter((j) => j.state === 'late'), danger = judged.filter((j) => j.state === 'danger');
  const off = schedules.filter((s) => !isOn(s)), offTriggers = sensors.filter((s) => !isOn(s));
  const allOff = schedules.length > 0 && off.length === schedules.length;
  const names = (all: typeof late) => [...all].sort((a, b) => (a.due ?? 0) - (b.due ?? 0)).map((j) => stepTitle(String(j.rule.asset_key ?? j.rule.name)));
  if (danger.length) {
    const first = Math.min(...danger.map((j) => j.due ?? Infinity));
    out.push({ id: 'danger', level: 'now', about: 'late', title: `${some(danger.length, 'table or file is', 'tables and files are')} about to be late`, text: Number.isFinite(first) && first > now ? `The first is due in ${howLong(first - now)}. There is still time to run it.` : 'There is still time to run them.', more: names(danger), go: { to: 'late' }, label: 'See which' });
  }
  if (late.length) out.push({ id: 'late', level: 'now', about: 'late', title: `${some(late.length, 'table or file is', 'tables and files are')} late`, text: `Out of ${rules.length.toLocaleString()} with a rule about how old they may get.${allOff ? ' All schedules are off, which is probably why.' : ''}`, more: names(late), go: { to: 'late' }, label: 'See which' });
  const triggers = offTriggers.length ? ` ${offTriggers.length < sensors.length ? `${offTriggers.length} of ${sensors.length} triggers are` : sensors.length === 1 ? 'The only trigger is' : `All ${sensors.length} triggers are`} off too.` : '';
  if (allOff) out.push({ id: 'alloff', level: late.length ? 'now' : 'look', about: 'schedules', title: schedules.length === 1 ? 'The only schedule is off' : `All ${schedules.length} schedules are off`, text: `Nothing starts by itself at a set time.${triggers} If that is on purpose, hide this.`, go: { to: 'schedules' }, label: 'See the schedules' });
  else if (off.length) out.push({ id: `off:${off.length}`, level: 'idea', about: 'schedules', title: `${some(off.length, 'schedule is', 'schedules are')} off`, text: `The other ${schedules.length - off.length} ${schedules.length - off.length === 1 ? 'is' : 'are'} on.`, more: off.map((s) => readable(s.name)), go: { to: 'schedules' }, label: 'See the schedules' });
  else if (!schedules.length && offTriggers.length && offTriggers.length === sensors.length) out.push({ id: 'triggersoff', level: 'look', about: 'schedules', title: sensors.length === 1 ? 'The only trigger is off' : `All ${sensors.length} triggers are off`, text: 'Nothing starts by itself. If that is on purpose, hide this.', go: { to: 'schedules' }, label: 'See the triggers' });
  return out;
}

export interface AgentHere { id: string; name: string; reads: (step: string) => string[]; order: string[] }
const DAYS = 30, WORTH_SAYING = 1; // dollars in that time
export function fromAgents(agents: AgentHere[], history: Record<string, AgentHistory>, now: number): Insight[] {
  const all = agents.map((a) => ({ a, runs: within(history[a.id], DAYS, now * 1000) })).filter((x) => x.runs.length).map((x) => ({ ...x, t: totalsOf(x.runs) }));
  const out: Insight[] = [];
  const dear = all.filter((x) => (x.t.cost ?? 0) >= WORTH_SAYING).sort((x, y) => y.t.cost! - x.t.cost!);
  for (const { a, runs, t } of dear.slice(0, EACH)) {
    const way = waysToSpendLess(runs, a.reads, a.order)[0];
    if (way) out.push({ id: `cost:${a.id}`, level: 'idea', about: 'agents', title: `${a.name} cost ${money(t.cost!)} in ${DAYS} days`, text: way.text, go: { to: 'agent', agent: a.id }, label: way.change ? 'See how to spend less' : 'See the agent' });
  }
  // A last run that failed is told once, with the pipeline it belongs to.
  for (const { a, t } of all.filter((x) => x.t.runs >= 2 && x.t.failed / x.t.runs >= 0.2).sort((x, y) => y.t.failed / y.t.runs - x.t.failed / x.t.runs).slice(0, EACH))
    out.push({ id: `fails:${a.id}`, level: t.failed === t.runs ? 'now' : 'look', about: 'agents', title: t.failed === t.runs ? `${a.name} failed every time in ${DAYS} days` : `${a.name} fails often`, text: `${t.failed} of ${t.runs} runs failed.`, go: { to: 'agent', agent: a.id }, label: 'See the agent' });
  return out;
}

export function fromMade(made: Record<string, { at: number | null; ok: boolean }>): Insight[] {
  const wrong = Object.entries(made).filter(([, m]) => !m.ok).map(([key]) => key);
  return wrong.length ? [{ id: `tries:${wrong.length}`, level: 'look', about: 'catalog', title: `${some(wrong.length, 'table or file wasn’t', 'tables and files weren’t')} made the last time ${wrong.length === 1 ? 'it was' : 'they were'} tried`, text: 'What you see in them is from before that, if there is anything.', more: wrong.map((key) => stepTitle(key)), go: { to: 'catalog' }, label: 'See the catalog' }] : [];
}

export function fromDrafts(waiting: string[]): Insight[] {
  return waiting.length ? [{ id: `drafts:${waiting.length}`, level: 'look', about: 'drafts', title: `${some(waiting.length, 'draft hasn’t', 'drafts haven’t')} been sent yet`, text: 'Nothing live changes until its pull request is opened and merged.', more: waiting, go: { to: 'drafts' }, label: 'See the drafts' }] : [];
}

const ORDER: Level[] = ['now', 'look', 'idea'];
export const byLevel = (all: Insight[]): Array<{ level: Level; items: Insight[] }> => ORDER.map((level) => ({ level, items: all.filter((i) => i.level === level) })).filter((g) => g.items.length);
