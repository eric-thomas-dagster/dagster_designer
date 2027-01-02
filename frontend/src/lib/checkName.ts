import { readable } from './agentFlow';

type Check = { kind: string; label: string; check_kind?: string | null };

const DBT: Record<string, [string, string]> = {
  not_null: ['No blanks', 'No blanks in'],
  unique: ['No duplicates', 'No duplicates in'],
  accepted_values: ['Only these values', 'Only known values in'],
  relationships: ['Exists in another table', 'Found in the other table:'],
};

/** What kind of check it is, in the words the new-monitor form uses. A kind it doesn't know keeps its own name. */
export const checkKind = (kind: string): string => DBT[kind]?.[0] ?? readable(kind);

/** A check's name in words: "not_null.customer_id" -> "No blanks in customer_id". */
export function checkName(m: Check): string {
  const kind = m.check_kind ?? '';
  if (m.kind === 'dbt_test' && DBT[kind] && m.label.startsWith(`${kind}.`)) return `${DBT[kind][1]} ${m.label.slice(kind.length + 1)}`;
  return m.kind === 'dbt_test' && m.label.includes('.') ? m.label : readable(m.label);
}
