/**
 * The simple "what and when" schedule: builds a cron_schedule component (Eric's component library) from a few choices.
 *
 * Where it lands is decided by the assets picked, not by the user:
 *   - assets in a Dagster+ deployment -> a draft per code location, promoted to the repo by pull request
 *   - assets in the laptop sandbox    -> written into the sandbox to try right away
 */

export type Cadence = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'custom';

export interface When {
  cadence: Cadence;
  /** "HH:MM", 24-hour. For hourly only the minutes are used. */
  time: string;
  /** 0 = Sunday ... 6 = Saturday (cron day-of-week). Weekly only. */
  weekday: number;
  /** Five-field cron. Custom only. */
  cron: string;
}

export interface PickableAsset {
  key: string;
  group: string;
  /** Code location; SANDBOX_LOCATION for the laptop sandbox. */
  location: string;
}

export const SANDBOX_LOCATION = '__sandbox__';

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parseTime(time: string): { h: number; m: number } {
  const [h, m] = time.split(':').map((x) => parseInt(x, 10));
  return { h: Number.isFinite(h) ? Math.min(23, Math.max(0, h)) : 0, m: Number.isFinite(m) ? Math.min(59, Math.max(0, m)) : 0 };
}

export function isValidCron(cron: string): boolean {
  const parts = cron.trim().split(/\s+/);
  return parts.length === 5 && parts.every((p) => /^[\d*/,\-A-Za-z?]+$/.test(p));
}

export function buildCron(w: When): string {
  const { h, m } = parseTime(w.time);
  switch (w.cadence) {
    case 'hourly': return `${m} * * * *`;
    case 'daily': return `${m} ${h} * * *`;
    case 'weekdays': return `${m} ${h} * * 1-5`;
    case 'weekly': return `${m} ${h} * * ${w.weekday}`;
    case 'custom': return w.cron.trim().split(/\s+/).join(' ');
  }
}

export function formatTime(time: string): string {
  const { h, m } = parseTime(time);
  const suffix = h < 12 ? 'AM' : 'PM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

/** "Runs every day at 6:00 AM" -- the line the dialog shows under the choices. */
export function describeWhen(w: When): string {
  const { m } = parseTime(w.time);
  switch (w.cadence) {
    case 'hourly': return m === 0 ? 'Runs every hour, on the hour' : `Runs every hour at :${String(m).padStart(2, '0')}`;
    case 'daily': return `Runs every day at ${formatTime(w.time)}`;
    case 'weekdays': return `Runs Monday to Friday at ${formatTime(w.time)}`;
    case 'weekly': return `Runs every ${WEEKDAYS[w.weekday] ?? 'week'} at ${formatTime(w.time)}`;
    case 'custom': return isValidCron(w.cron) ? `Runs on the cron schedule "${buildCron(w)}"` : 'Enter a cron expression with five fields, like 0 6 * * *';
  }
}

/** A cron expression as the choices that make it; anything else is custom. */
export function whenOf(cron: string): When {
  const text = cron.trim().split(/\s+/).join(' ');
  const [, m, h, days] = /^(\d{1,2}) (\d{1,2}|\*) \* \* (\*|1-5|[0-6])$/.exec(text) ?? [];
  const time = `${(h ?? '6').replace('*', '0').padStart(2, '0')}:${(m ?? '0').padStart(2, '0')}`;
  const base: When = { cadence: 'custom', time, weekday: /^[0-6]$/.test(days ?? '') ? Number(days) : 1, cron: text };
  if (m === undefined || (h === '*' && days !== '*')) return base;
  return { ...base, cadence: h === '*' ? 'hourly' : days === '*' ? 'daily' : days === '1-5' ? 'weekdays' : 'weekly' };
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'assets';
}

/** e.g. "daily_contacts" (one group) or "hourly_orders_clean" (one asset) or "weekly_3_assets". */
export function suggestName(assets: PickableAsset[], w: When): string {
  const prefix = w.cadence === 'weekdays' ? 'weekday' : w.cadence === 'custom' ? 'scheduled' : w.cadence;
  if (assets.length === 0) return `${prefix}_schedule`;
  if (assets.length === 1) return `${prefix}_${slug(assets[0].key.split('/').pop() || assets[0].key)}`;
  const groups = new Set(assets.map((a) => a.group).filter(Boolean));
  if (groups.size === 1) return `${prefix}_${slug([...groups][0])}`;
  return `${prefix}_${assets.length}_assets`;
}

/** One schedule per code location: a schedule lives in one location's code, so a pick across locations is split. */
export function splitByLocation(assets: PickableAsset[]): Map<string, PickableAsset[]> {
  const out = new Map<string, PickableAsset[]>();
  for (const a of assets) {
    const list = out.get(a.location) ?? [];
    list.push(a);
    out.set(a.location, list);
  }
  return out;
}

export interface ScheduleAttributes {
  schedule_name: string;
  cron_expression: string;
  asset_keys: string[];
  execution_timezone?: string;
  default_status: 'RUNNING' | 'STOPPED';
}

export function buildAttributes(opts: {
  name: string;
  when: When;
  assets: PickableAsset[];
  timezone?: string;
  startNow: boolean;
}): ScheduleAttributes {
  const attrs: ScheduleAttributes = {
    schedule_name: opts.name,
    cron_expression: buildCron(opts.when),
    asset_keys: opts.assets.map((a) => a.key),
    default_status: opts.startNow ? 'RUNNING' : 'STOPPED',
  };
  if (opts.timezone) attrs.execution_timezone = opts.timezone;
  return attrs;
}
