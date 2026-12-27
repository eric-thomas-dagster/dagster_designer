/** A step's form for people who don't know the component: what it needs first, in plain words, and the rest tucked away. */
import { classifyGenericField, prettifyFieldName, type GenericFieldGroupKey } from './genericFields';
import { visibleWhenRules } from './fieldVisibility';
import { componentTypeWords } from './simpleMode';

type Props = Record<string, any>;

const NAMES = ['asset_name', 'asset_key', 'sensor_name', 'schedule_name', 'job_name', 'check_name'];
const INPUTS = /^(source|asset_keys?|(?!additional).*_asset_keys?)$/;
const CREDENTIAL = /(_env_var|^api_key|^password|^username|^user|^host|^account|token|secret)$/;
/** Settings about how a step runs. Fine to change, never the first thing to ask. */
const PLUMBING = /(timeout|retr(y|ies)|interval|batch|chunk|poll|verify|^reset_|default_status|log_|^max_|dry_run|^on_|strict|encoding|_format$|metadata|cache|parallel|concurren|persist|^hash_|prefix|suffix|io_manager|resource_key)/;
/** What a step is about, even when its author left it optional. */
const POINT = /^(on|by|how|columns?|group_by|sort_by|query|sql|prompt|method)$/;
/** A form with few required fields still shows this many, so it says what the step can do. */
const ENOUGH = 4;

export interface FormParts {
  main: string[];
  /** Sign-in fields a saved connection takes the place of. */
  signIn: string[];
  more: string[];
  groups: Partial<Record<GenericFieldGroupKey, string[]>>;
}

const empty = (v: unknown) => v === undefined || v === null || v === '' || (typeof v === 'object' && Object.keys(v as object).length === 0);

/**
 * Sorts a component's fields into what to show first, more settings, and the settings every step has.
 * `saved` is what the step had when the form opened. It isn't what is being typed: a field must not move while in use.
 */
export function arrangeFields(properties: Props, required: string[], saved: Props = {}, special: (name: string) => boolean = () => false,
  connection: (name: string) => boolean = () => false): FormParts {
  const parts: FormParts = { main: [], signIn: [], more: [], groups: {} };
  const own: string[] = [];
  for (const name of Object.keys(properties)) {
    const group = special(name) ? null : classifyGenericField(name);
    if (group && !required.includes(name)) (parts.groups[group] ??= []).push(name);
    else own.push(name);
  }
  const changed = (n: string) => !empty(saved[n]) && JSON.stringify(saved[n]) !== JSON.stringify(properties[n]?.default);
  const credential = (n: string) => CREDENTIAL.test(n) && !/^hash_|^destination_/.test(n);
  if (own.some(connection)) {
    parts.signIn = own.filter((n) => credential(n) && !required.includes(n) && !special(n));
    own.splice(0, own.length, ...own.filter((n) => !parts.signIn.includes(n)));
  }
  const needed = (n: string) => required.includes(n) || special(n) || INPUTS.test(n) || POINT.test(n) || credential(n) || changed(n)
    || !!properties[n]?.['x-dagster-required-when'] || !!properties[n]?.['x-dagster-required-unless'];
  const first = new Set(own.filter(needed));
  let room = ENOUGH - first.size;
  for (const n of own) {
    if (room <= 0) break;
    if (first.has(n) || PLUMBING.test(n) || visibleWhenRules(properties[n]).length || /json|jinja|regex/i.test(n)) continue;
    first.add(n);
    room -= 1;
  }
  // A field that belongs to a choice stays next to it, wherever the choice is.
  for (let again = true; again;) {
    again = false;
    for (const n of own) if (!first.has(n) && visibleWhenRules(properties[n]).some((r) => first.has(r.field))) { first.add(n); again = true; }
  }
  const rank = (n: string) => (NAMES.includes(n) && required.includes(n) ? 0 : INPUTS.test(n) ? 1 : special(n) ? 2 : required.includes(n) ? 3 : 4);
  parts.main = own.filter((n) => first.has(n) && !visibleWhenRules(properties[n]).length).sort((a, b) => rank(a) - rank(b));
  // Dependents go right after the field they depend on.
  for (const n of own.filter((o) => first.has(o) && !parts.main.includes(o))) {
    const at = Math.max(...visibleWhenRules(properties[n]).map((r) => parts.main.indexOf(r.field)));
    let end = at + 1;
    while (at >= 0 && end < parts.main.length && visibleWhenRules(properties[parts.main[end]]).some((r) => r.field === parts.main[at])) end += 1;
    parts.main.splice(at < 0 ? parts.main.length : end, 0, n);
  }
  parts.more = own.filter((n) => !first.has(n));
  return parts;
}

const WORDS: Record<string, { label: string; help?: string }> = {
  asset_name: { label: 'Name', help: 'What to call the result, for example clean_orders.' },
  upstream_asset_key: { label: 'Reads from', help: 'The step whose result this one works on.' },
  upstream_asset_keys: { label: 'Reads from', help: 'The steps whose results this one works on.' },
  left_asset_key: { label: 'First table', help: 'The step it comes from.' },
  right_asset_key: { label: 'Second table', help: 'The step it comes from.' },
  additional_asset_keys: { label: 'More tables' },
  ascending: { label: 'Smallest first', help: 'A to Z, lowest or oldest first. Untick to turn it around.' },
  group_name: { label: 'Group', help: 'Steps in the same group sit together on the map.' },
  asset_tags: { label: 'Tags' },
  kinds: { label: 'Labels on its box' },
  deps: { label: 'Runs after', help: 'Steps that have to finish before this one starts.' },
  include_preview_metadata: { label: 'Keep a preview of the result' },
  preview_rows: { label: 'Rows in the preview' },
  na_position: { label: 'Where blank values go' },
  freshness_max_lag_minutes: { label: 'Out of date after (minutes)' },
  freshness_cron: { label: 'Should be ready by' },
  retry_policy_max_retries: { label: 'Times to try again' },
  retry_policy_delay_seconds: { label: 'Seconds between tries' },
  partition_type: { label: 'Split by' },
  partition_start: { label: 'First date' },
};

const JOIN: typeof WORDS = {
  on: { label: 'Match rows on', help: 'The columns both tables have in common.' },
  how: { label: 'Which rows to keep', help: 'What happens to rows with no match in the other table.' },
  left_on: { label: 'Match on, in the first table', help: 'Only when the columns have different names.' },
  right_on: { label: 'Match on, in the second table', help: 'Only when the columns have different names.' },
};

/** Names that say nothing by themselves ("By"). Their short description is the better label. */
const VAGUE = /^(by|on|how|to|top|k|n)$/i;

/** A field's label and help text. Outside Simple mode the setting keeps its own name. */
export function fieldWords(name: string, schema: any, simple: boolean, label = prettifyFieldName(name)): { label: string; help?: string } {
  const description: string | undefined = schema?.description || undefined;
  if (VAGUE.test(name) && description && description.length <= 40 && !/[:(]/.test(description)) return { label: description.replace(/\.$/, '') };
  // A label that depends on another choice was written for this component.
  const plain = simple && !schema?.['x-dagster-label-by'] ? (/\bjoin/i.test(description ?? '') && JOIN[name]) || WORDS[name] : undefined;
  return plain ? { label: plain.label, help: plain.help ?? description } : { label, help: description };
}

const JOIN_KINDS: Record<string, string> = {
  inner: 'Only rows that match', left: 'Everything in the first table', right: 'Everything in the second table', outer: 'Everything in both tables',
  cross: 'Every combination of rows', semi: 'Rows of the first table that have a match', anti: 'Rows of the first table without a match',
};

/** What a join choice does, with its usual name after it. Undefined when it isn't one. */
export function joinWords(name: string, description: string | undefined, option: string): string | undefined {
  return name === 'how' && /\bjoin/i.test(description ?? '') && JOIN_KINDS[option] ? `${JOIN_KINDS[option]} (${option})` : undefined;
}

/** "SortComponent" -> "Sort". A name that was written for people stays as it is. */
export function stepTitle(name: string, type: string): string {
  return /Component$/.test(name) && !/\s/.test(name) ? componentTypeWords(name || type) : name;
}

/** Most steps that take data by SQL want `{kind: warehouse_query, sql}`; the ones that send data out want `{kind: sql, query}`. */
export function sourceTakesOnlySql(sourceSchema: any): boolean {
  const d = String(sourceSchema?.description ?? '');
  return /kind: *['"]?warehouse_query/.test(d) && !/kind: *['"]?(sql|csv|inline)\b/.test(d);
}

type Step = { id: string; label?: string; attributes?: Props | null };
type Graph = { nodes: Array<{ id: string; data?: any }>; edges: Array<{ source: string; target: string }> };

/**
 * What the lines into a step's box say it reads, for its `upstream_asset_keys`. Empty when the step has no such setting
 * (Dagster won't load a project with a setting a component doesn't know) or already says what it reads.
 */
export function inputsFromMap(step: Step, graph: Graph, properties: Props): string[] {
  const has = (n: string) => !empty(step.attributes?.[n]);
  if (!properties.upstream_asset_keys || ['source', 'steps', 'upstream_asset_key', 'upstream_asset_keys'].some(has)) return [];
  const box = graph.nodes.find((n) => n.id === step.id || (!!step.label && n.data?.label === step.label));
  return !box ? [] : graph.edges.filter((e) => e.target === box.id).map((e) => {
    const from = graph.nodes.find((n) => n.id === e.source);
    return from?.data?.asset_key || from?.data?.label || e.source;
  });
}
