/** What the catalog shows of an asset, so that every one fits on a line. */

/** Tags that tools put on for themselves. They say nothing to a person looking for something. */
const OF_TOOLS = /^(dagster|dagster-community|insights|\.dagster)\//;
export const ownTags = (tags: string[]): string[] => tags.filter((t) => !OF_TOOLS.test(t));
/** `source=shop` as people would say it; a tag without a value is only its name. */
export const tagWords = (t: string): string => t.replace(/[=:]\s*$/, '').replace(/[=:]\s*(?=\S)/, ': ');

const UNITS: Array<[number, string]> = [[31_536_000, 'year'], [2_592_000, 'month'], [86_400, 'day'], [3_600, 'hour'], [60, 'minute']];
/** "3 days ago". `at`: seconds. */
export function ago(at: number, now = Date.now()): string {
  const s = now / 1000 - at;
  for (const [size, name] of UNITS) if (s >= size) { const n = Math.floor(s / size); return `${n} ${name}${n === 1 ? '' : 's'} ago`; }
  return 'just now';
}
