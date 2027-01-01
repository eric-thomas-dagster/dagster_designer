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

/** The other crons people write often, in words: every so many minutes or hours, some weekdays, some days of the month. */
function otherCron(cron: string): string | null {
  const [m, h, day, month, week, more] = cron.trim().split(/\s+/);
  if (!week || more || month !== '*') return null;
  const every = /^\*\/(\d{1,2})$/;
  if (h === '*' && day === '*' && week === '*' && every.test(m) && 60 % Number(m.slice(2)) === 0) return m === '*/1' ? 'Runs every minute' : `Runs every ${m.slice(2)} minutes`;
  if (m === '*' && h === '*' && day === '*' && week === '*') return 'Runs every minute';
  // "8-59/10", as Airflow projects stagger their jobs: every 10 minutes, starting 8 minutes past the hour.
  const part = h === '*' && day === '*' && week === '*' ? m.match(/^(\d{1,2})(?:-(\d{1,2}))?\/(\d{1,2})$/) : null;
  if (part) {
    const [from, to, step] = [Number(part[1]), Number(part[2] ?? 59), Number(part[3])];
    const last = from + Math.floor((to - from) / step) * step;
    const past = (minute: number) => `:${String(minute).padStart(2, '0')}`;
    if (step >= 1 && last > from && last <= 59) {
      const allHour = last + step === from + 60; // no gap before the next hour's first
      return `Runs every ${step === 1 ? 'minute' : `${step} minutes`}${allHour ? (from ? `, starting at ${past(from)}` : '') : ` from ${past(from)} to ${past(last)} of each hour`}`;
    }
  }
  const hours = h.match(/^(\d{1,2})-(\d{1,2})$/);
  if (hours && day === '*' && (week === '*' || week === '1-5') && every.test(m) && 60 % Number(m.slice(2)) === 0) {
    const step = Number(m.slice(2));
    const at = (hour: string, minute: number) => formatTime(`${hour.padStart(2, '0')}:${String(minute).padStart(2, '0')}`);
    return `Runs every ${step === 1 ? 'minute' : `${step} minutes`} from ${at(hours[1], 0)} to ${at(hours[2], 60 - step)}${week === '1-5' ? ', Monday to Friday' : ''}`;
  }
  if (!/^\d{1,2}$/.test(m)) return null;
  if (day === '*' && week === '*' && every.test(h) && 24 % Number(h.slice(2)) === 0) return h === '*/1' ? null : `Runs every ${h.slice(2)} hours${Number(m) ? `, ${Number(m)} minutes past` : ''}`;
  if (!/^\d{1,2}(,\d{1,2})*$/.test(h)) return null;
  const times = h.split(',').map((x) => formatTime(`${x.padStart(2, '0')}:${m.padStart(2, '0')}`));
  const list = (all: string[]) => (all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}` : all[0]);
  if (day === '*' && week === '*') return `Runs every day at ${list(times)}`;
  if (day === '*' && week === '1-5') return `Runs Monday to Friday at ${list(times)}`;
  if (day === '*' && /^[0-7](,[0-7])*$/.test(week)) return `Runs every ${list(week.split(',').map((d) => WEEKDAYS[Number(d) % 7]))} at ${list(times)}`;
  if (week === '*' && /^\d{1,2}(,\d{1,2})*$/.test(day)) return `Runs every month on day ${list(day.split(','))} at ${list(times)}`;
  return null;
}

/** "Runs every day at 6:00 AM" -- the line the dialog shows under the choices. */
export function describeWhen(w: When): string {
  const { m } = parseTime(w.time);
  switch (w.cadence) {
    case 'hourly': return m === 0 ? 'Runs every hour, on the hour' : `Runs every hour at :${String(m).padStart(2, '0')}`;
    case 'daily': return `Runs every day at ${formatTime(w.time)}`;
    case 'weekdays': return `Runs Monday to Friday at ${formatTime(w.time)}`;
    case 'weekly': return `Runs every ${WEEKDAYS[w.weekday] ?? 'week'} at ${formatTime(w.time)}`;
    case 'custom': return isValidCron(w.cron) ? otherCron(buildCron(w)) ?? `Runs on the cron schedule "${buildCron(w)}"` : 'Enter a cron expression with five fields, like 0 6 * * *';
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
