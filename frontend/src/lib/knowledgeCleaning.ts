/** What a knowledge base does with messy text before it is searched: a few switches, each one a step of the component. */
import { extractComponentId } from './componentId';

type Step = Record<string, any>;
type Settings = Record<string, any>;

export type TextKind = 'text' | 'markdown' | 'code';
export interface Cleaning {
  /** Personal data is replaced, such as by [EMAIL]. */
  personal: boolean;
  /** The same passage is kept once. */
  repeats: boolean;
  /** Passages of a document that hasn't turned up for this many days are deleted. */
  days: number | null;
  /** How the text is split. */
  kind: TextKind;
}

export const DEFAULT_DAYS = 30;

/** Passage length and overlap that suit each kind. */
export const SPLITS: Record<TextKind, { label: string; help: string; size: number; overlap: number }> = {
  text: { label: 'Plain text', help: 'By length, without cutting a sentence in half.', size: 500, overlap: 50 },
  markdown: { label: 'Pages with headings (Markdown)', help: 'At the headings, so each passage knows which section it is from.', size: 800, overlap: 80 },
  code: { label: 'Source code', help: 'At functions and classes, not in the middle of one.', size: 1000, overlap: 100 },
};

const find = (steps: Step[], op: string) => steps.find((s) => s?.op === op);
const kindOf = (chunk?: Step): TextKind => (chunk?.strategy === 'markdown' || chunk?.strategy === 'code' ? chunk.strategy : 'text');

export function cleaningOf(steps: Step[]): Cleaning {
  return {
    personal: !!find(steps, 'sensitivity'), repeats: !!find(steps, 'dedupe'),
    days: Number(find(steps, 'stamp')?.ttl_days) || null, kind: kindOf(find(steps, 'chunk')),
  };
}

/** How to split, as settings of the chunk step. A way of splitting this form doesn't name stays until another is picked. */
export function splitSettings(saved: Step, kind: TextKind, idColumn: string): Step {
  if (kind === kindOf(saved)) return saved;
  const { strategy: _strategy, path_column: _path, ...rest } = saved;
  // A document's ID is its path or address, which tells the language.
  return kind === 'text' ? rest : { ...rest, strategy: kind, ...(kind === 'code' && idColumn ? { path_column: idColumn } : {}) };
}

/** The steps between splitting and sorting. Personal data goes first: two passages can differ only by a name of somebody's address. */
export const cleaningSteps = (c: Cleaning, saved: Step[]): Step[] => [
  ...(c.personal ? [{ id: 'personal_data_hidden', ...find(saved, 'sensitivity'), op: 'sensitivity', action: 'redact' }] : []),
  ...(c.repeats ? [{ id: 'repeats_dropped', mode: 'normalized', ...find(saved, 'dedupe'), op: 'dedupe' }] : []),
];

export const expirySteps = (c: Cleaning, saved: Step[]): Step[] =>
  (c.days ? [{ id: 'dated', ...find(saved, 'stamp'), op: 'stamp', ttl_days: c.days }] : []);

/** Whether the switches say everything about these steps. One set up differently needs the full form. */
export function fitsCleaning(steps: Step[]): boolean {
  return steps.every((s) => {
    if (s.op === 'sensitivity') return s.action === 'redact' && s.engine !== 'presidio' && !s.detectors && !s.text_column;
    if (s.op === 'stamp') return Number(s.ttl_days) > 0 && !s.columns && !s.valid_until_column;
    if (s.op === 'dedupe') return !s.within && !s.text_column;
    return true;
  });
}

/** What kind of text a document source returns, when its settings tell. */
export function kindFrom(componentType?: string | null, attributes: Settings = {}): TextKind {
  const id = componentType ? extractComponentId(componentType) : '';
  if (id === 'github_documents') return /files/.test(attributes.resources ?? 'files') ? 'markdown' : 'text';
  if (id === 'document_corpus') return /\.mdx?$/.test(attributes.file_glob ?? '') ? 'markdown' : /\.(py|js|ts|tsx|go|rs|java|rb)$/.test(attributes.file_glob ?? '') ? 'code' : 'text';
  return 'text';
}

const count = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;

/** What the last run cleaned up, in words. */
export function cleanedInRun(metadata?: Array<{ label: string; value: unknown }> | null): string[] {
  const raw = metadata?.find((m) => m.label === 'step_metadata')?.value;
  let steps: Settings;
  try { steps = typeof raw === 'string' ? JSON.parse(raw) : raw as Settings; } catch { return []; }
  const said: string[] = [];
  for (const s of Object.values(steps ?? {}) as Step[]) {
    if (s?.op === 'sensitivity' && s.pii_chunks) said.push(`personal data found in ${count(s.pii_chunks, 'passage')}`);
    if (s?.op === 'dedupe' && s.duplicates_dropped) said.push(`${count(s.duplicates_dropped, 'repeated passage')} left out`);
    if (s?.op === 'write_vector_store' && s.expired_deleted) said.push(`${count(s.expired_deleted, 'old passage')} deleted`);
  }
  return said;
}
