/** What a table cell says in one line. A step may put a list or a group of values in one cell; String() makes that "[object Object]". */
type Group = Record<string, unknown>;
const isGroup = (v: unknown): v is Group => typeof v === 'object' && v !== null && !Array.isArray(v);

/** "2026-12-03T00:00:00.000" -> "2026-12-03", "2026-12-03T09:30:00.000" -> "2026-12-03 09:30:00": how a computer passes a date on isn't how anybody writes one. */
export const plainDate = (s: string): string => s.replace(/^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(\.\d+)?$/, (_, day, time, part = '') =>
  (time === '00:00:00' && !+part ? day : `${day} ${time}${+part ? part : ''}`));

export function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) {
    if (!v.some((x) => typeof x === 'object' && x !== null)) return v.map(cellText).join(', ');
    return `${v.length} ${isTimed(v) ? (v.length === 1 ? 'part' : 'parts') : v.length === 1 ? 'item' : 'items'}`;
  }
  if (isGroup(v)) return Object.entries(v).map(([k, x]) => `${k}: ${cellText(x)}`).join(', ');
  return typeof v === 'string' ? plainDate(v) : String(v);
}

/** Pieces of speech with the second they start at, as the transcribing steps write them. */
export function isTimed(v: unknown): v is (Group & { start_seconds: number })[] {
  return Array.isArray(v) && v.length > 0 && v.every((x) => isGroup(x) && typeof x.start_seconds === 'number' && 'text' in x);
}

/** 75.4 -> "1:15" */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const two = (n: number) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** The columns and rows of a cell that holds a list of groups. */
export function innerTable(v: unknown): { columns: string[]; rows: Group[] } | null {
  if (!Array.isArray(v) || !v.length || !v.every(isGroup)) return null;
  return { columns: [...new Set(v.flatMap((x) => Object.keys(x)))], rows: v };
}

/** Whether a cell holds more than its one line shows. */
export const hasMore = (v: unknown): boolean => (typeof v === 'object' && v !== null ? cellText(v) !== '' : typeof v === 'string' && (v.length > 60 || v.includes('\n')));
