/** What an agent's step wrote, sorted into something to read: a list of handled items, a set of details, or plain writing. */
import { readable } from './agentFlow';

export interface HandledItem {
  /** What went in. */
  about: string;
  /** Who handled it, or the category it got. */
  tag: string | null;
  /** What came back: writing, or details. */
  answer: AgentAnswer;
  failed: boolean;
}
export type AgentAnswer =
  | { kind: 'text'; text: string }
  | { kind: 'details'; details: Array<{ name: string; value: string }> }
  | { kind: 'items'; items: HandledItem[] }
  /** Something with a title or parts, as a report has. `sections` are in the order they were written. */
  | { kind: 'document'; title: string; lead: string; figures: Array<{ name: string; value: string }>; details: Array<{ name: string; value: string }>; sections: Array<{ heading: string; text: string }> };

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** A record in a line: what it is, then the rest of it by name. */
const inLine = (r: Record<string, unknown>): string =>
  Object.entries(r).map(([k, v]) => [k, plain(v)]).filter(([, v]) => v).map(([k, v], i) => (i === 0 ? v : `${readable(k)}: ${v}`)).join(' · ');
const plain = (v: unknown): string =>
  v === null || v === undefined ? '' : Array.isArray(v) ? v.map(plain).join(v.some(isRecord) ? '; ' : ', ') : isRecord(v) ? inLine(v) : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v);
/** A list of records has a line for each. */
const lines = (v: unknown): string => (Array.isArray(v) && v.length > 0 && v.every(isRecord) ? v.map((r) => `• ${inLine(r)}`).join('\n') : plain(v));
/** How the step got there, not what it says. */
const WORKINGS = ['text', 'selected_specialist', 'router_reasoning', 'routing_source', 'extracted', 'is_error', 'error', 'tool_args_resolved', 'item'];

function details(record: Record<string, unknown>): AgentAnswer {
  return { kind: 'details', details: Object.entries(record).map(([name, value]) => ({ name: readable(name), value: lines(value) })) };
}

const TITLES = ['title', 'headline', 'heading', 'name'];
const LEADS = ['summary', 'lead', 'intro', 'introduction', 'tagline', 'subtitle', 'body', 'text', 'content'];
const words = (v: unknown): v is string => typeof v === 'string' && !!v.trim();

/** One part of a report: its own heading, its writing, and its points. */
function section(part: Record<string, unknown>, fallback: string): { heading: string; text: string } {
  const named = TITLES.find((k) => words(part[k]));
  const text = Object.entries(part).filter(([k, v]) => k !== named && v !== null && v !== '').map(([k, v]) =>
    words(v) ? (LEADS.includes(k) || v.length > 80 ? v : `**${readable(k)}:** ${v}`)
      : Array.isArray(v) ? v.map((x) => `- ${plain(x)}`).join('\n') : `**${readable(k)}:** ${plain(v)}`).join('\n\n');
  return { heading: named ? String(part[named]) : fallback, text };
}

/** A record that reads like a report; null when it is only a few details. */
function document(r: Record<string, unknown>): AgentAnswer | null {
  const parts = Object.entries(r).filter(([k, v]) => k === 'sections' && Array.isArray(v) && v.some(isRecord));
  const titled = TITLES.find((k) => words(r[k]));
  const led = LEADS.find((k) => words(r[k]) && k !== titled);
  if (!parts.length && !(titled && led && String(r[led]).length > 80) && !(Object.keys(r).length === 1 && led) && !(Object.keys(r).length === 2 && titled && titled !== 'name' && led)) return null;
  const out: Extract<AgentAnswer, { kind: 'document' }> = { kind: 'document', title: titled ? String(r[titled]) : '', lead: led ? String(r[led]) : '', figures: [], details: [], sections: [] };
  for (const [k, v] of Object.entries(r)) {
    if (k === titled || k === led || v === null || v === '' || (Array.isArray(v) && !v.length)) continue;
    if (Array.isArray(v) && v.every((x) => isRecord(x) && words(x.label) && 'value' in x)) out.figures.push(...v.map((x) => ({ name: String((x as any).label), value: plain((x as any).value) })));
    else if (k === 'sections' && Array.isArray(v)) out.sections.push(...v.filter(isRecord).map((x) => section(x, '')));
    else if (Array.isArray(v)) out.sections.push({ heading: readable(k), text: v.map((x) => `- ${plain(x)}`).join('\n') });
    else if (words(v) && v.length > 160) out.sections.push({ heading: readable(k), text: v });
    else out.details.push({ name: readable(k), value: plain(v) });
  }
  return out;
}

/** What is there of some JSON that stops halfway, closed so it can be read. Undefined when that can't be done. */
export function closeJson(text: string): unknown {
  const open: string[] = [];
  /** Where it could stop, and what would have to be closed there. */
  const stops: Array<[number, string]> = [];
  let inside = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inside) { if (c === '\\') i++; else if (c === '"') inside = false; continue; }
    if (c === '"') inside = true;
    else if (c === '{' || c === '[') { open.push(c === '{' ? '}' : ']'); stops.push([i + 1, [...open].reverse().join('')]); }
    else if (c === '}' || c === ']') open.pop();
    else if (c === ',') stops.push([i, [...open].reverse().join('')]);
  }
  const close = [...open].reverse().join('');
  const tries = [...(inside ? [text.replace(/\\(u[0-9a-f]{0,3})?$/i, '') + '…"' + close] : [text + close]), ...stops.slice(-20).reverse().map(([at, end]) => text.slice(0, at) + end)];
  for (const t of tries) try { return JSON.parse(t); } catch { /* stopped somewhere worse */ }
  return undefined;
}

function item(row: Record<string, unknown>): HandledItem {
  // A row of a table is spread out next to the answer; a line of text is under `item`.
  const rest = Object.entries(row).filter(([k]) => !WORKINGS.includes(k));
  const about = row.item !== undefined ? (isRecord(row.item) ? Object.values(row.item).map(plain).join(' · ') : plain(row.item)) : rest.map(([, v]) => plain(v)).filter(Boolean).join(' · ');
  const failed = row.is_error === true;
  return {
    about, failed,
    tag: typeof row.selected_specialist === 'string' ? readable(row.selected_specialist) : null,
    answer: failed ? { kind: 'text', text: plain(row.error) } : isRecord(row.extracted) ? details(row.extracted) : readAnswer(plain(row.text)),
  };
}

/** `cut`: it may stop halfway. */
export function readAnswer(text: string, cut = false): AgentAnswer {
  const body = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, '$1');
  if (/^[[{]/.test(body)) {
    try {
      let value: unknown;
      try { value = JSON.parse(body); } catch (e) { if (!cut || (value = closeJson(body.replace(/^```(?:json)?\s*/, ''))) === undefined) throw e; }
      // A step that writes JSON gives its text, and once more what is in it: the second one is for reading.
      if (isRecord(value) && isRecord(value.extracted) && Object.keys(value).every((k) => k === 'extracted' || k === 'text' || WORKINGS.includes(k))) value = value.extracted;
      if (isRecord(value)) return document(value) ?? details(value);
      if (Array.isArray(value) && value.length > 0 && value.every((r) => isRecord(r) && 'text' in r)) return { kind: 'items', items: value.map(item) };
      if (Array.isArray(value) && value.length > 0 && value.every((r) => typeof r === 'string')) return { kind: 'text', text: value.map((s) => `- ${s}`).join('\n') };
      if (Array.isArray(value) && value.length > 0 && value.every(isRecord)) return { kind: 'document', title: '', lead: '', figures: [], details: [], sections: value.map((r, i) => section(r, `${i + 1}`)) };
    } catch { /* writing that starts with a bracket */ }
  }
  return { kind: 'text', text };
}
