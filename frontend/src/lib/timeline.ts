// When schedules and triggers went off, and when they will, laid out on one line each.
import type { Automation, PastTick } from '@/services/api';
import { pastRows, type PastRow } from './automationHistory';
import { cronTimes } from './cronTimes';

export type Tone = PastRow['tone'] | 'next' | 'off';
/** The times that fall in one small part of the line, as one mark. */
export interface Mark { left: number; tone: Tone; from: number; to: number; count: number; runs: PastTick['runs']; says: string }
export interface Line { automation: Automation; marks: Mark[]; next: number | null }

export const PARTS = 96;
const WORST: Tone[] = ['bad', 'busy', 'good', 'quiet', 'next', 'off'];
export const keyOf = (a: { kind: string; code_location: string; name: string }) => `${a.kind}:${a.code_location}:${a.name}`;

export function timeline(automations: Automation[], past: Record<string, PastTick[]>, now: number, reach: number): Line[] {
  const start = now - reach;
  const width = (2 * reach) / PARTS;
  const lines = automations.map((a): Line => {
    const marks = new Map<string, Mark>();
    const put = (at: number, tone: Tone, runs: PastTick['runs'], says: string) => {
      const part = Math.min(PARTS - 1, Math.floor((at - start) / width));
      const id = `${at > now}:${part}`;
      const m = marks.get(id);
      if (!m) { marks.set(id, { left: part / PARTS, tone, from: at, to: at, count: 1, runs, says }); return; }
      if (WORST.indexOf(tone) < WORST.indexOf(m.tone)) { m.tone = tone; m.says = says; }
      m.from = Math.min(m.from, at); m.to = Math.max(m.to, at); m.count += 1; m.runs = [...m.runs, ...runs];
    };
    for (const r of pastRows([{ name: a.name, ticks: past[keyOf(a)] ?? [] }])) if (r.at >= start && r.at <= now) put(r.at, r.tone, r.runs, r.says);
    const coming = a.cron ? cronTimes(a.cron, a.timezone, now + 1, now + reach) : [];
    for (const t of coming) put(t, a.on ? 'next' : 'off', [], a.on ? 'Will go off' : 'Would go off if it were on');
    return { automation: a, marks: [...marks.values()].sort((x, y) => x.from - y.from), next: a.on ? coming[0] ?? null : null };
  });
  // On before off, the soonest first; then by name.
  return lines.sort((x, y) => Number(y.automation.on) - Number(x.automation.on) || (x.next ?? Infinity) - (y.next ?? Infinity) || x.automation.name.localeCompare(y.automation.name));
}
