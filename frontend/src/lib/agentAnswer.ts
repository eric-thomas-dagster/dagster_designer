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
  | { kind: 'items'; items: HandledItem[] };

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

export function readAnswer(text: string): AgentAnswer {
  const body = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, '$1');
  if (/^[[{]/.test(body)) {
    try {
      const value = JSON.parse(body);
      if (isRecord(value)) return details(value);
      if (Array.isArray(value) && value.length > 0 && value.every((r) => isRecord(r) && 'text' in r)) return { kind: 'items', items: value.map(item) };
      if (Array.isArray(value) && value.length > 0 && value.every((r) => typeof r === 'string')) return { kind: 'text', text: value.map((s) => `- ${s}`).join('\n') };
    } catch { /* writing that starts with a bracket */ }
  }
  return { kind: 'text', text };
}
