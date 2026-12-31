// "Share as an app": what colleagues can choose in it, suggested from the table's own rows.
import type { AssetDataPreview } from '@/services/api';

export type How = 'between' | 'is' | 'contains' | 'at_least' | 'at_most';
export interface AppQuestion { column: string; how: How; label: string; options?: string[]; numbers?: boolean }
export interface AppColumn { name: string; kind: 'date' | 'number' | 'text'; /** Few enough different values to pick from. */ values?: string[] }

/** More than this is a search box and not a list. */
const MOST = 25;
const DAY = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}.*)?$/;

export const HOW_LABEL: Record<How, string> = {
  between: 'From one day until another', is: 'Pick one from a list', contains: 'Search for a word', at_least: 'At least', at_most: 'At most',
};
export const howsFor = (c: AppColumn): How[] => [
  ...(c.kind === 'date' ? (['between'] as How[]) : []), ...(c.values ? (['is'] as How[]) : []),
  ...(c.kind === 'number' ? (['at_least', 'at_most'] as How[]) : (['contains'] as How[])),
];

export const readable = (column: string) => {
  const t = column.replace(/[_\s]+/g, ' ').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

export function columnsOf(preview: Pick<AssetDataPreview, 'data' | 'columns'>): AppColumn[] {
  const rows = preview.data ?? [];
  return (preview.columns ?? Object.keys(rows[0] ?? {})).filter((c) => !c.includes('@')).map((name) => {
    const got = rows.map((r) => r[name]).filter((v) => v !== null && v !== undefined && v !== '');
    const kind = got.length && got.every((v) => typeof v === 'number') ? 'number'
      : got.length && got.every((v) => typeof v === 'string' && DAY.test(v)) ? 'date' : 'text';
    const plain = got.every((v) => typeof v !== 'object' && !String(v).includes('|') && String(v).trim() !== '' && String(v).length <= 60);
    const different = [...new Set(got.map(String))];
    const list = kind !== 'date' && plain && different.length > 0 && different.length <= MOST;
    return { name, kind, ...(list ? { values: kind === 'number' ? different.sort((a, b) => Number(a) - Number(b)) : different.sort((a, b) => a.localeCompare(b)) } : {}) };
  });
}

export function questionOn(c: AppColumn, how: How = howsFor(c)[0]): AppQuestion {
  return { column: c.name, how, label: readable(c.name), ...(how === 'is' ? { options: c.values, ...(c.kind === 'number' ? { numbers: true } : {}) } : {}) };
}

/** A day range and up to two lists whose values come back in several rows, such as a status. */
export function suggested(columns: AppColumn[], rows: number): AppQuestion[] {
  const day = columns.find((c) => c.kind === 'date');
  const lists = columns.filter((c) => c.kind === 'text' && c.values && c.values.length > 1 && c.values.length <= rows / 2)
    .sort((a, b) => a.values!.length - b.values!.length).slice(0, 2);
  return [...(day ? [day] : []), ...lists].map((c) => questionOn(c));
}

/** "Shop orders report" becomes shop_orders_report, with a number when the project has that already. */
export function nameFor(title: string, taken: string[]): string {
  const base = title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase().slice(0, 40).replace(/_+$/, '') || 'app';
  const start = /^\d/.test(base) ? `app_${base}` : base;
  const free = (n: string) => ![n, `${n}_app`, `${n}_online`].some((x) => taken.includes(x));
  let n = start;
  for (let i = 2; !free(n); i++) n = `${start}_${i}`;
  return n;
}
