/** One list of everything a person may want to go to, and the best matches for what they type. */
export type FoundKind = 'page' | 'agent' | 'data' | 'schedule' | 'check' | 'run' | 'project' | 'do';
export const KIND_NAMES: Record<FoundKind, string> = { page: 'Go to', agent: 'Agents', data: 'On the map', schedule: 'Schedules', check: 'Checks', run: 'Runs', project: 'Other projects', do: 'Do' };

export interface Findable {
  id: string; kind: FoundKind; name: string;
  /** Shown next to the name. */
  about?: string;
  /** Other words it is found by, such as the columns of a table. */
  also?: string[];
  go: () => void;
}
export interface Match extends Findable { /** The other word that matched, when the name didn't. */ because?: string }

const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[_\-./]+/g, ' ');

function score(word: string, text: string): number {
  const at = text.indexOf(word);
  if (at < 0) return 0;
  if (text === word) return 5;
  return at === 0 ? 4 : text[at - 1] === ' ' ? 3 : 1;
}

/** The best matches: every typed word has to be in the name, in the words next to it, or in one of its other words. */
export function find(all: Findable[], typed: string, most = 12): Match[] {
  const words = plain(typed).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const found: Array<{ m: Match; points: number; n: number }> = [];
  all.forEach((f, n) => {
    const name = plain(f.name), about = plain(f.about ?? '');
    let points = 0, because: string | undefined;
    for (const w of words) {
      const inName = score(w, name) * 10;
      const other = inName ? undefined : f.also?.find((a) => plain(a).includes(w));
      const p = inName || (other ? 5 : 0) || Math.min(score(w, about), 2);
      if (!p) return;
      if (other) because = other;
      points += p;
    }
    if (name === words.join(' ')) points += 20;
    found.push({ m: because ? { ...f, because } : f, points, n });
  });
  return found.sort((a, b) => b.points - a.points || a.n - b.n).slice(0, most).map((x) => x.m);
}

/** Together by kind, the kind of the best match first. */
export function grouped(matches: Match[]): Array<{ kind: FoundKind; items: Match[] }> {
  const by = new Map<FoundKind, Match[]>();
  for (const m of matches) by.set(m.kind, [...(by.get(m.kind) ?? []), m]);
  return [...by].map(([kind, items]) => ({ kind, items }));
}
