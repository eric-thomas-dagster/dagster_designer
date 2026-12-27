/** Everyday words for what a component's name puts another way. Left: what people type. Right: whole words to look for in names.
 *  One way only: "combine" finds joins, but "join" doesn't find everything that combines. */
const SAME: [string, string][] = [
  ['combine merge', 'join union merge'], ['stack append', 'union'], ['dedupe duplicate', 'unique dedup'], ['compare difference diff', 'compare changes'],
  ['group by|total|sum|average|count|aggregate', 'summarize'], ['order by|arrange', 'sort'], ['where condition', 'filter'],
  ['delete rows|remove rows|drop rows|keep rows', 'filter'], ['delete columns|remove columns|drop columns|choose columns|pick columns|keep columns|hide columns', 'select'],
  ['calculate calculated calculation compute math', 'formula'], ['if then', 'formula'], ['vlookup xlookup', 'lookup join'],
  ['missing blank empty null', 'imputation cleansing'], ['missing value|empty value|null value|blank value|empty cell|blank cell', 'imputation cleansing'], ['fix tidy', 'cleansing parser standardize'],
  ['summary condense shorten', 'summarize summarizer'], ['text', 'document'], ['read', 'extractor'], ['scrape', 'firecrawl jina sitemap'],
  ['categorize category organize', 'classifier'], ['label tag', 'classifier'], ['feeling mood emotion tone', 'sentiment'], ['picture photo', 'image'],
  ['predict prediction trend', 'forecast predict prediction'], ['unusual strange weird spike fraud', 'anomaly outlier'], ['validate validation verify test', 'check'],
  ['fake dummy mock test', 'synthetic demo'], ['mask hide privacy sensitive personal gdpr anonymize', 'pii masking'],
  ['location place coordinates latitude', 'geocoder address'], ['zip postcode postal', 'address geocoder'],
  ['chart graph plot visualize visualization', 'chart dashboard'], ['report', 'dashboard'],
  ['spreadsheet', 'excel sheets csv'], ['export save store upload', 'write'], ['import', 'load'],
  ['notify notification remind reminder alert', 'message alert notification email'], ['mail', 'email gmail'],
  ['approve signoff', 'approval'], ['sign off', 'approval'], ['chatbot bot assistant', 'agent agentic'], ['gpt chatgpt', 'openai'], ['claude', 'anthropic'],
  ['every day|every hour|every week|every month|every morning|every night|daily|hourly|weekly|monthly|nightly|cron|timer', 'schedule automatically'],
  ['crm', 'salesforce hubspot pipedrive'], ['payment', 'stripe paypal square'], ['accounting bookkeeping', 'quickbooks xero netsuite'],
  ['helpdesk', 'zendesk freshdesk freshservice intercom tickets'], ['instagram', 'facebook meta'],
];
const WORDS: [string, string[]][] = [];
const PHRASES: [string[], string[]][] = [];
for (const [typed, find] of SAME) {
  for (const t of typed.includes('|') || typed === 'if then' || typed === 'sign off' ? typed.split('|') : typed.split(' ')) {
    if (t.includes(' ')) PHRASES.push([t.split(' '), find.split(' ')]);
    else WORDS.push([t, find.split(' ')]);
  }
}

const FILLER = new Set(['a', 'an', 'the', 'to', 'of', 'my', 'for', 'and', 'or', 'with', 'in', 'on', 'into', 'from', 'up', 'out', 'me', 'i', 'want', 'two', 'some', 'all']);
/** What something is done to. Only dropped when nothing matches with it: "predict sales" is a forecast. */
const THINGS = new Set(['text', 'data', 'table', 'file', 'row', 'column', 'cell', 'field', 'value', 'name', 'number', 'code', 'sale', 'revenue', 'customer', 'thing', 'list']);

/** "tickets" -> "ticket" */
export const single = (w: string) => (w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w);

/** Something to look for: the words as typed, or any of the others in a name. */
export interface Term { words: string[]; also: string[]; thing: boolean }

export function termsOf(typed: string[]): Term[] {
  const terms: Term[] = [];
  for (let i = 0; i < typed.length; i++) {
    const phrase = PHRASES.find(([p]) => p.every((w, k) => single(w) === single(typed[i + k] ?? '')));
    if (phrase) {
      terms.push({ words: typed.slice(i, i + phrase[0].length), also: phrase[1], thing: false });
      i += phrase[0].length - 1;
      continue;
    }
    const w = typed[i];
    const us = w.replace(/is(e|ed|ing|ation)$/, 'iz$1');
    // From five letters on it helps while the word is still being typed.
    const also = WORDS.filter(([t]) => t === single(us) || (us.length > 4 && t.startsWith(us))).flatMap(([, find]) => find);
    terms.push({ words: [w], also: us === w ? also : [us, ...also], thing: THINGS.has(single(w)) });
  }
  // "top 10": the number says how many, not what.
  const kept = terms.filter((t) => t.words.length > 1 || !(FILLER.has(t.words[0]) || /^\d{1,3}$/.test(t.words[0])));
  return kept.length ? kept : terms;
}
