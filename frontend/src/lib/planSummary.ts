import { resolveSimpleMode } from './simpleMode';
import { stepTitle as nameOnMap } from './stepTitle';
// Plain-language wording for an AI plan, for people who have never used Dagster.
//
// The backend sends `summary` (the planner's own, or one it built from the picks) and a `display_name` per pick.
// This mirrors backend/app/services/plan_summary.py so a backend that predates those fields, or a plan with an
// empty summary, still shows something readable at the top of the plan card.

export interface PlanPickLike {
  component_type: string;
  asset_name: string;
  config?: Record<string, any> | null;
  action?: string;
  display_name?: string | null;
}

const MAX_SUMMARY_CHARS = 300;
const SCHEDULE_KEYS = ['cron_schedule', 'cron', 'cron_expression', 'schedule', 'schedule_cron'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** `sales_summary` -> "Sales summary". */
export function humanize(identifier: string): string {
  const words = (identifier || '')
    .replace(/[_\-.]+/g, ' ')
    .trim()
    .replace(/([a-z])([A-Z])/g, '$1 $2');
  return words ? words[0].toUpperCase() + words.slice(1).toLowerCase() : '';
}

/** The component's human name: the backend's display_name, else its id in words. */
export function pickDisplayName(pick: PlanPickLike): string {
  return (pick.display_name || '').trim() || humanize(pick.component_type);
}

function clock(minute: string, hour: string): string | null {
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour)) return null;
  const m = Number(minute);
  const h = Number(hour);
  if (m > 59 || h > 23) return null;
  return `${h}:${String(m).padStart(2, '0')}`;
}

/** Common five-field crons in plain words ("Every day at 7:00"); null for anything less common. */
export function cronToWords(cron: string): string | null {
  const presets: Record<string, string> = {
    '@hourly': 'Every hour',
    '@daily': 'Every day at 0:00',
    '@midnight': 'Every day at 0:00',
    '@weekly': 'Every Sunday at 0:00',
    '@monthly': 'On the 1st of every month at 0:00',
  };
  const c = String(cron).trim().split(/\s+/).join(' ');
  if (presets[c]) return presets[c];
  const parts = c.split(' ');
  if (parts.length !== 5) return null;
  const [minute, hour, dom, month, dow] = parts;
  if (month !== '*') return null;
  if (hour === '*' && dom === '*' && dow === '*') {
    if (minute === '*') return 'Every minute';
    if (/^\*\/\d+$/.test(minute)) return `Every ${Number(minute.slice(2))} minutes`;
    if (/^\d+$/.test(minute)) return 'Every hour';
    return null;
  }
  if (/^\*\/\d+$/.test(hour) && dom === '*' && dow === '*' && /^\d+$/.test(minute)) {
    return `Every ${Number(hour.slice(2))} hours`;
  }
  const at = clock(minute, hour);
  if (!at) return null;
  if (dom === '*' && dow === '*') return `Every day at ${at}`;
  if (dom === '*' && ['1-5', 'MON-FRI', 'mon-fri'].includes(dow)) return `Every weekday at ${at}`;
  if (dom === '*' && /^\d$/.test(dow) && Number(dow) <= 7) return `Every ${DAYS[Number(dow) % 7]} at ${at}`;
  if (dow === '*' && /^\d+$/.test(dom)) {
    const n = Number(dom);
    const suffix = n % 100 >= 10 && n % 100 <= 20 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] || 'th';
    return `On the ${n}${suffix} of every month at ${at}`;
  }
  return null;
}

function scheduleIn(config: Record<string, any> | null | undefined): string | null {
  if (!config || typeof config !== 'object') return null;
  for (const key of SCHEDULE_KEYS) {
    let value = config[key];
    if (value && typeof value === 'object') value = value.cron_schedule || value.cron;
    if (typeof value === 'string' && value.trim()) return cronToWords(value) || `On schedule ${value.trim()}`;
  }
  return null;
}

/** The first schedule any pick sets, in plain words. */
export function schedulePhrase(picks: PlanPickLike[]): string | null {
  for (const p of picks) {
    if ((p.action || 'add') === 'remove') continue;
    const found = scheduleIn(p.config);
    if (found) return found;
  }
  return null;
}

/** A step's title on the plan card: in Simple mode the name its box will have on the map, since "Polars Pipeline" says how
 *  it is built and not what it is; else the component's name. For a step that is there already, what happens to it. */
export function stepTitle(pick: PlanPickLike, simple = resolveSimpleMode()): string {
  const action = pick.action || 'add';
  const name = pick.asset_name ? nameOnMap(pick.asset_name, null, simple) : 'a step';
  if (action === 'remove') return `Remove ${name}`;
  if (action === 'edit') return `Change ${name}`;
  return simple && pick.asset_name ? name : pickDisplayName(pick);
}

function stepPhrase(pick: PlanPickLike): string {
  const action = pick.action || 'add';
  if (action === 'remove') return pick.asset_name ? `remove ${pick.asset_name}` : 'remove an asset';
  if (action === 'edit') return pick.asset_name ? `change ${pick.asset_name}` : 'change an asset';
  const name = pickDisplayName(pick);
  return pick.asset_name ? `${name} (${pick.asset_name})` : name;
}

function joinWords(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function clean(text: string): string {
  const t = text.split(/\s+/).filter(Boolean).join(' ');
  return t.length > MAX_SUMMARY_CHARS ? `${t.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…` : t;
}

/** A summary built from the picks alone: their order, names and any schedule. */
export function fallbackPlanSummary(picks: PlanPickLike[]): string {
  if (picks.length === 0) return '';
  const steps = picks.map(stepPhrase);
  const shown = steps.length <= 5 ? steps : [...steps.slice(0, 4), `${steps.length - 4} more steps`];
  const body = joinWords(shown);
  const when = schedulePhrase(picks);
  const text = when ? `${when}: ${body}.` : `${steps.length} step${steps.length === 1 ? '' : 's'}: ${body}.`;
  return clean(text[0].toUpperCase() + text.slice(1));
}

/** What the plan card shows at the top: the backend's summary when it sent one, otherwise the fallback. */
export function planSummary(plan: { summary?: string | null; picks: PlanPickLike[] }): string {
  if (plan.picks.length === 0) return '';
  return clean(plan.summary || '') || fallbackPlanSummary(plan.picks);
}
