const NUMBERS = /^\d{4}[-/]\d{1,2}([-/]\d{1,2})?(?!\d)|^\d{1,2}[-/]\d{1,2}[-/](\d{4}|\d{2})(?!\d)/;
const MONTH = /\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/i;

/** Whether text is written like a date. Date.parse alone also takes "Customer 1" and "Room 12" for one. */
export function looksLikeDate(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  const text = v.trim();
  if (Number.isNaN(Date.parse(text))) return false;
  return NUMBERS.test(text) || (MONTH.test(text) && /^(\w{3,9},?\s+)?(\w{3,9}\.?\s+\d{1,4}|\d{1,2}[\s-]\w{3,9})\b/.test(text));
}
