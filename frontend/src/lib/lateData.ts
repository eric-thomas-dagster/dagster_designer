// How each late-data rule is doing now: late, about to be, or fine.
import type { LateRule, PrimitiveItem } from '@/services/api';
import { cronTimes } from './cronTimes';
import { describeWhen, whenOf } from './quickSchedule';

export type LateState = 'late' | 'danger' | 'on_time' | 'unknown';
export interface Judged { rule: PrimitiveItem; state: LateState; /** When it had to be, or has to be, updated again. */ due: number | null }

/** The last part of the time it is allowed. Someone can still do something about it then. */
const CLOSE = 0.25;
const DAY = 86_400;
const SAID: Record<string, LateState> = { HEALTHY: 'on_time', WARNING: 'danger', DEGRADED: 'late' };

export function judge(rule: PrimitiveItem, now: number): Judged {
  const p = rule.policy ?? {};
  const last: number | null = rule.last_updated ?? null;
  const said: Judged = { rule, state: SAID[rule.status] ?? 'unknown', due: null };
  if (last === null) return said;
  if (p.type === 'time_window' && p.fail_window_seconds) {
    const due = last + p.fail_window_seconds;
    const warn = p.warn_window_seconds && now >= last + p.warn_window_seconds;
    return { rule, due, state: now > due ? 'late' : warn || due - now < CLOSE * p.fail_window_seconds ? 'danger' : 'on_time' };
  }
  if (p.type === 'cron' && p.deadline_cron) {
    const window = p.lower_bound_delta_seconds ?? 0;
    // The first time it had to be there by that the last update was too early for.
    const due = [35 * DAY, 400 * DAY].map((far) => cronTimes(p.deadline_cron, p.timezone, last + window + 1, Math.max(now, last) + far, 1)[0]).find((t) => t);
    if (!due) return said;
    return { rule, due, state: now > due ? 'late' : due - now < CLOSE * window ? 'danger' : 'on_time' };
  }
  return said;
}

/** On this computer, when each was last updated is read apart from the rules. */
export const withLastMade = (rules: PrimitiveItem[], made?: Record<string, { at: number | null }>): PrimitiveItem[] =>
  rules.map((r) => (r.last_updated || !r.asset_key ? r : { ...r, last_updated: made?.[r.asset_key]?.at ?? undefined }));

/** "2 days", "5 hours", "12 minutes": one unit is enough to know how bad it is. */
export function howLong(seconds: number): string {
  const s = Math.abs(seconds);
  const [n, unit] = s >= 2 * DAY ? [Math.round(s / DAY), 'day'] : s >= 5400 ? [Math.round(s / 3600), 'hour'] : [Math.max(1, Math.round(s / 60)), 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

export function stateWords({ state, due }: Judged, now: number): string {
  if (state === 'unknown') return 'Not known yet';
  if (state === 'late') return due ? `Late by ${howLong(now - due)}` : 'Late';
  return due ? `Due in ${howLong(due - now)}` : state === 'danger' ? 'Getting late' : 'On time';
}

/** A rule read from Dagster+ as the form has it. None for one the form can't show, like a deadline once a month. */
export function asRule(policy: Record<string, any> | undefined | null): LateRule | undefined {
  const p = policy ?? {};
  if (p.type === 'time_window' && p.fail_window_seconds) return { hours: p.fail_window_seconds / 3600 };
  const at = p.type === 'cron' && p.lower_bound_delta_seconds === DAY && /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5)$/.exec(p.deadline_cron ?? '');
  return at ? { by: `${at[2].padStart(2, '0')}:${at[1].padStart(2, '0')}`, weekdays: at[3] === '1-5', timezone: p.timezone ?? 'UTC' } : undefined;
}

/** The rule itself, in words. */
export function ruleWords(rule: PrimitiveItem): string {
  const p = rule.policy ?? {};
  if (p.type === 'time_window' && p.fail_window_seconds) return `At least every ${howLong(p.fail_window_seconds)}`;
  if (p.type === 'cron' && p.deadline_cron) {
    const said = describeWhen(whenOf(p.deadline_cron)).replace(/^Runs /, '').replace('Monday to Friday', 'every weekday').replace(/ at (?=\d)/, ' by ').replace(/^./, (c) => c.toUpperCase());
    return `${said}${p.timezone === 'UTC' ? ' UTC' : p.timezone ? `, ${String(p.timezone).split('/').pop()!.replace(/_/g, ' ')} time` : ''}`;
  }
  return rule.description;
}

const WORST: LateState[] = ['danger', 'late', 'on_time', 'unknown'];
/** What can still be saved first, soonest due on top. Then what is late, the longest first. */
export const worstFirst = (a: Judged, b: Judged): number => WORST.indexOf(a.state) - WORST.indexOf(b.state) || (a.due ?? Infinity) - (b.due ?? Infinity);

/** The groups, those with most to look at first. */
export function byGroup(all: Judged[]): Array<{ name: string; items: Judged[]; look: number }> {
  const groups = new Map<string, Judged[]>();
  for (const j of all) { const g = j.rule.group || 'No group'; groups.set(g, [...(groups.get(g) ?? []), j]); }
  return [...groups].map(([name, items]) => ({ name, items: [...items].sort(worstFirst), look: items.filter((j) => j.state === 'late' || j.state === 'danger').length }))
    .sort((a, b) => b.look - a.look || b.items.length - a.items.length || a.name.localeCompare(b.name));
}
