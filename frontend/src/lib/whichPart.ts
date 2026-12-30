import type { PartitionDef } from '@/services/api';

export interface PartQuestion {
  title: string;
  /** What the picker is labelled. */
  label: string;
  /** A calendar fits: one part for each day. */
  calendar: boolean;
}

/** How to ask which part of a step to run, in the words its split goes by. Type names come from Dagster
 *  ("DailyPartitionsDefinition") or from the project's settings ("daily"). */
export function partQuestion(def: PartitionDef | null | undefined): PartQuestion {
  const type = (def?.type || '').toLowerCase();
  const keys = def?.partition_keys || [];
  const days = keys.length > 0 && keys.every((k) => /^\d{4}-\d{2}-\d{2}$/.test(k));
  for (const [word, title] of [['hour', 'Which hour?'], ['week', 'Which week?'], ['month', 'Which month?']]) {
    if (type.startsWith(word)) return { title, label: word[0].toUpperCase() + word.slice(1), calendar: false };
  }
  if (type.startsWith('dai')) return { title: 'Which day?', label: 'Day', calendar: days };
  return { title: 'Which part?', label: 'Part', calendar: false };
}

/** "1 day", "12 days": what a number of parts is called. */
export function parts(count: number, def: PartitionDef | null | undefined): string {
  const one = partQuestion(def).label.toLowerCase();
  return `${count.toLocaleString()} ${one}${count === 1 ? '' : 's'}`;
}

/** Whether `key` can be run. A long list arrives as its first and last hundred, so a day in between is judged by its date. */
export function canRunPart(key: string, def: PartitionDef | null | undefined): boolean {
  const keys = def?.partition_keys || [];
  if (keys.includes(key)) return true;
  if (!partQuestion(def).calendar || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
  return (def?.partition_count ?? keys.length) > keys.length && key > keys[0] && key < keys[keys.length - 1];
}
