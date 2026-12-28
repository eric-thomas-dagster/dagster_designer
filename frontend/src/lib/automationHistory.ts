import type { PastTick } from '@/services/api';

export interface PastRow extends Pick<PastTick, 'at' | 'runs'> { name: string; says: string; why: string | null; tone: 'good' | 'bad' | 'busy' | 'quiet' }

const FAILED = new Set(['FAILURE', 'CANCELED']);
const DONE = new Set(['SUCCESS', ...FAILED]);

/** The times several schedules and triggers went off as one list, newest first. Going off and how its runs went are two different things. */
export function pastRows(all: Array<{ name: string; ticks: PastTick[] }>): PastRow[] {
  return all.flatMap(({ name, ticks }) => ticks.map((t): PastRow => {
    const row = { name, at: t.at, runs: t.runs, why: null };
    if (t.status === 'FAILURE') return { ...row, says: "Couldn't start anything", why: t.problem?.trim() || null, tone: 'bad' };
    if (t.status === 'STARTED') return { ...row, says: 'Going off now', tone: 'busy' };
    if (t.status === 'SKIPPED' || !t.runs.length) return { ...row, says: 'Started nothing', why: t.why, tone: 'quiet' };
    return { ...row, says: `Started ${t.runs.length === 1 ? 'a run' : `${t.runs.length} runs`}`,
      tone: t.runs.some((r) => FAILED.has(r.status)) ? 'bad' : t.runs.every((r) => DONE.has(r.status)) ? 'good' : 'busy' };
  })).sort((a, b) => b.at - a.at);
}
