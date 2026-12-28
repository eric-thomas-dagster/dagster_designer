// When a cron expression goes off, in the timezone it is written for.

const NAMED: Record<string, string> = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *' };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY = 86_400;

function field(text: string, low: number, high: number, names: string[] = []): Set<number> | null {
  const number = (s: string) => { const i = names.indexOf(s.toLowerCase()); return i >= 0 ? i + low : /^\d+$/.test(s) ? Number(s) : NaN; };
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const [range, step = '1'] = part.split('/');
    const every = Number(step);
    const [a, b] = range === '*' || range === '?' ? [low, high] : range.includes('-') ? range.split('-').map(number) : [number(range), part.includes('/') ? high : number(range)];
    if (!(every >= 1) || !(a >= low) || !(b <= high) || a > b) return null;
    for (let n = a; n <= b; n += every) out.add(n);
  }
  return out;
}

const clocks = new Map<string, Intl.DateTimeFormat>();
function clock(timezone: string): Intl.DateTimeFormat {
  let found = clocks.get(timezone);
  if (!found) {
    const make = (timeZone: string) => new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    try { found = make(timezone); } catch { found = make('UTC'); }
    clocks.set(timezone, found);
  }
  return found;
}

/** What the clock on the wall says there, as if it were UTC. Seconds, like every time here. */
function wall(at: number, timezone: string): number {
  const p = Object.fromEntries(clock(timezone).formatToParts(at * 1000).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000;
}

function at(wanted: number, timezone: string): number {
  const guess = wanted - (wall(wanted, timezone) - wanted);
  return guess + (wanted - wall(guess, timezone));
}

/** Every time from `from` up to and including `to`, oldest first, at most `most`. Dagster writes several crons as a list. */
export function cronTimes(cron: string, timezone: string | null | undefined, from: number, to: number, most = 2000): number[] {
  const text = cron.trim();
  if (text.startsWith('[')) {
    const all = [...text.matchAll(/["']([^"']+)["']/g)].flatMap((m) => cronTimes(m[1], timezone, from, to, most));
    return [...new Set(all)].sort((a, b) => a - b).slice(0, most);
  }
  const parts = (NAMED[text] ?? text).split(/\s+/);
  if (parts.length !== 5) return [];
  const [minutes, hours, days, months, week] = [field(parts[0], 0, 59), field(parts[1], 0, 23), field(parts[2], 1, 31), field(parts[3], 1, 12, MONTHS), field(parts[4], 0, 7, DAYS)];
  if (!minutes || !hours || !days || !months || !week) return [];
  if (week.has(7)) week.add(0);
  // Cron's own rule: with both a day of the month and a weekday, either will do.
  const anyDay = /^[*?]/.test(parts[2]);
  const anyWeekday = /^[*?]/.test(parts[4]);
  const zone = timezone || 'UTC';
  const out: number[] = [];
  const last = wall(to, zone) + DAY;
  for (let day = Math.floor(wall(from, zone) / DAY) * DAY; day <= last && out.length < most; day += DAY) {
    const d = new Date(day * 1000);
    const inMonth = days.has(d.getUTCDate());
    const inWeek = week.has(d.getUTCDay());
    if (!months.has(d.getUTCMonth() + 1) || !(anyDay || anyWeekday ? inMonth && inWeek : inMonth || inWeek)) continue;
    for (const h of [...hours].sort((a, b) => a - b)) for (const m of [...minutes].sort((a, b) => a - b)) {
      const t = at(day + h * 3600 + m * 60, zone);
      if (t >= from && t <= to && out.length < most && t !== out[out.length - 1]) out.push(t);
    }
  }
  return out;
}
