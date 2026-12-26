/** What a component is for, in the words of someone who doesn't know Dagster's. */
export interface Pickable { id?: string; name: string; description?: string | null; category?: string; tags?: string[]; own?: boolean }

const GROUPS: { title: string; categories: string[] }[] = [
  { title: 'Bring in data', categories: ['ingestion', 'source', 'external'] },
  { title: 'Clean and reshape', categories: ['transformation'] },
  { title: 'AI and agents', categories: ['ai'] },
  { title: 'Analyze', categories: ['analytics'] },
  { title: 'Check data', categories: ['check', 'observation'] },
  { title: 'Send data out', categories: ['sink', 'reverse_etl'] },
  { title: 'Run and react', categories: ['jobs', 'sensor', 'schedule'] },
  { title: 'Connections and storage', categories: ['resource', 'io_manager'] },
];
export const OWN = 'Made by your team';
const OTHER = 'More';

export const groupOf = (c: Pickable): string => (c.own ? OWN : GROUPS.find((g) => g.categories.includes(c.category ?? ''))?.title ?? OTHER);

/** The groups that have something in them, in the order people work. */
export function groupsOf(all: Pickable[]): { title: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const c of all) counts.set(groupOf(c), (counts.get(groupOf(c)) ?? 0) + 1);
  return [OWN, ...GROUPS.map((g) => g.title), OTHER].filter((t) => counts.has(t)).map((title) => ({ title, count: counts.get(title)! }));
}

/** "hooli.components.CronScheduleComponent" → "Cron Schedule". Names with spaces were written for people already. */
export function plainName(name: string): string {
  if (/\s/.test(name)) return name;
  const last = name.slice(name.lastIndexOf('.') + 1);
  return last.replace(/Component$/, '').replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim() || last;
}

/** The first sentence, without code marks or the technical name some start with ("SyntheticPdfGeneratorComponent — generate…"). */
export function plainDescription(text?: string | null): string {
  const flat = (text ?? '').replace(/[`*]/g, '').replace(/\s+/g, ' ').replace(/^\s*\w+Component\s*[—–:-]\s*/, '').trim();
  const first = flat.match(/^.{20,}?[.!?](?=\s|$)/)?.[0] ?? flat;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

/** What people reach for most. Shown first until they search. */
const COMMON = [
  'dataframe_from_csv', 'google_sheets_ingestion', 'salesforce_ingestion', 'database_query', 'synthetic_data_generator',
  'dataframe_transformer', 'dataframe_join', 'summarize', 'unique_dedup', 'sql_transform',
  'agentic_pipeline', 'litellm_agent', 'text_classifier', 'document_summarizer', 'enhanced_data_quality_checks',
  'dataframe_to_csv', 'dataframe_to_snowflake', 'slack_message_send', 'cron_schedule', 'litellm_resource',
];

/** The team's own first, then the common ones, then the rest as they came. */
export function commonFirst<T extends Pickable>(all: T[]): T[] {
  const place = (c: T) => (c.own ? -1 : COMMON.includes(c.id ?? '') ? COMMON.indexOf(c.id ?? '') : COMMON.length);
  return all.map((c) => ({ c, at: place(c) })).sort((a, b) => a.at - b.at).map((x) => x.c);
}

/** Everything that has all the words, best first: words in the name count more than words in the description. */
export function findComponents<T extends Pickable>(all: T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return commonFirst(all);
  const scored: { c: T; score: number }[] = [];
  for (const c of all) {
    const name = c.name.toLowerCase();
    const rest = `${c.description ?? ''} ${(c.tags ?? []).join(' ')}`.toLowerCase();
    if (!words.every((w) => name.includes(w) || rest.includes(w))) continue;
    scored.push({ c, score: words.reduce((s, w) => s + (name.startsWith(w) ? 4 : name.split(/\s+/).includes(w) ? 3 : name.includes(w) ? 2 : 0), 0) });
  }
  return scored.sort((a, b) => b.score - a.score || a.c.name.length - b.c.name.length).map((s) => s.c);
}
