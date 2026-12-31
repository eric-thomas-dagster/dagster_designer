/** What a column holds, in a word: "whole number" for int64, BIGINT or Int32. Null when the type isn't one of the usual ones. */
export function columnTypeWord(type: string | null | undefined): string | null {
  const t = (type ?? '').trim().toLowerCase();
  if (!t) return null;
  if (/^(u?int\d*|big_?int|small_?int|tiny_?int|integer|long)\b/.test(t)) return 'whole number';
  if (/^(float\d*|double|decimal|numeric|number|real)\b/.test(t)) return 'number';
  if (/^(datetime|timestamp)/.test(t)) return 'date and time';
  if (/^date/.test(t)) return 'date';
  if (/^bool/.test(t)) return 'yes or no';
  if (/^(str|string|text|varchar|char|utf8|large_string|category|object)\b/.test(t)) return 'text';
  return null;
}
