/** Templates people make from steps they already have. Each is a pipeline template with `own`: its steps keep their settings, and
 *  only names, connections, the tables they read and what was ticked to be asked change with every copy. */
import { readable } from './agentFlow';
import { extractComponentId } from './componentId';
import type { BatchInstallItem } from './installViaCli';
import { pathFieldKind } from './pathFields';
import type { PipelineTemplate, TemplateField } from './pipelineTemplates';

type Json = any;
type Attributes = Record<string, Json>;
interface Component { id: string; component_type: string; label?: string; attributes?: Attributes }
export interface Project { components: Component[]; graph: { nodes: any[]; edges: any[] } }

export const YOURS = 'Yours';
/** Stands for the name of the copy, where a copy would otherwise write over what the first one made. */
const NAME = '{{$name}}';
const LIBRARY = 'dagster_community_components.';

const isObject = (v: unknown): v is Attributes => typeof v === 'object' && v !== null && !Array.isArray(v);
const REFERS = /asset|upstream|(^|_)deps?($|_)|resource|server|sensor|job|schedule|selection|(^|_)(table|from|left|right|inputs?|prefix|target)($|_)/i;
const SAYS = /column|label|title|description|text|prompt|instructions/i;
/** Changes the names a setting refers to, and leaves the same word alone where it is a column or a sentence. `linked`: the steps this
 *  one reads, whose names change in its queries too. Another table in a query is one of a database. */
export function renamed(value: Json, to: (name: string) => string | undefined, path: string[] = [], agent = false, linked?: Set<string>): Json {
  const key = path[path.length - 1] ?? '';
  // An agent's own steps are known by ids of their own, which can be the same words.
  const refers = !SAYS.test(key) && path.some((p) => REFERS.test(p)) && !(key === 'table' && path[0] === 'tables') // a table of a database
    && !(agent && (path[0] === 'outputs' || ['id', 'source', 'sources'].includes(key)));
  if (Array.isArray(value)) return value.map((v) => renamed(v, to, path, agent, linked));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [refers ? to(k) ?? k : k, renamed(v, to, [...path, k], agent, linked)]));
  if (typeof value !== 'string') return value;
  if (/(^|_)(sql|query)$/i.test(key)) return value.replace(/[A-Za-z_]\w*/g, (w) => (linked?.has(w) ? to(w) : undefined) ?? w);
  if (!refers) return value;
  const parts = value.split(',').map((p) => p.trim());
  return to(value) ?? (parts.length > 1 && parts.every((p) => to(p)) ? parts.map((p) => to(p)).join(',') : value);
}
const isAgent = (component: string) => component === 'agentic_pipeline';
const idOf = (c: Component) => extractComponentId(c.component_type);
const keyOf = (n: any): string => String(n?.data?.asset_key || n?.id);

/** Everything in a step's settings that is one of these names. */
function refersTo(c: Component, names: Set<string>): Set<string> {
  const found = new Set<string>();
  renamed(c.attributes ?? {}, (n) => { if (names.has(n)) found.add(n); return undefined; }, [], isAgent(idOf(c)));
  return found;
}
function connectionsUsed(value: Json, key = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => connectionsUsed(v, key));
  if (isObject(value)) return Object.entries(value).flatMap(([k, v]) => connectionsUsed(v, k));
  return typeof value === 'string' && value && /resource_key$/.test(key) ? [value] : [];
}

export interface Choice { id: string; title: string; group: string; makes: string[]; /** Why it can't be in a template. */ cannot?: string }

/** The steps of a project a template can be made of, in the order they run. */
export function stepsOf(project: Project): Choice[] {
  const nodes = project.graph.nodes.filter((n) => (n.data?.node_kind ?? n.node_kind) === 'asset');
  const keys = new Map(nodes.map((n) => [String(n.id), keyOf(n)]));
  const makes = new Map<string, any[]>();
  for (const n of nodes) if (n.data?.component_id) makes.set(n.data.component_id, [...(makes.get(n.data.component_id) ?? []), n]);
  const after = new Map<string, string[]>();
  for (const e of project.graph.edges) if (keys.has(e.source) && keys.has(e.target)) after.set(keys.get(e.target)!, [...(after.get(keys.get(e.target)!) ?? []), keys.get(e.source)!]);
  const deep = new Map<string, number>();
  const depth = (k: string, seen: string[] = []): number => {
    if (deep.has(k)) return deep.get(k)!;
    const d = seen.includes(k) ? 0 : Math.max(0, ...(after.get(k) ?? []).map((s) => depth(s, [...seen, k]) + 1));
    deep.set(k, d);
    return d;
  };
  return project.components.filter((c) => makes.has(c.id)).map((c) => {
    const own = makes.get(c.id)!, made = own.map(keyOf);
    const known = new Set(made), prefix = c.attributes?.asset_name_prefix || c.attributes?.asset_name;
    const named = refersTo(c, known);
    const reads = made.flatMap((k) => after.get(k) ?? []).filter((k) => !known.has(k));
    const cannot = !c.component_type.startsWith(LIBRARY) ? 'It comes from code of this project.'
      : !made.every((k) => named.has(k) || (prefix && k.startsWith(`${prefix}_`))) ? 'A copy of it would have the same name.'
        : refersTo(c, new Set(reads)).size < new Set(reads).size ? 'What it reads was connected by hand on the map.' : undefined;
    return { id: c.id, title: readable(c.attributes?.asset_name_prefix || made[0]), group: String(own[0].data?.group_name ?? ''), makes: made, cannot, at: Math.min(...made.map((k) => depth(k))) };
  }).sort((a, b) => a.at - b.at).map(({ at: _, ...c }) => c);
}

export interface Question { step: string; setting: string; label: string; /** Ticked to start with. */ suggested: boolean }
export interface Plan {
  steps: Choice[];
  /** What the steps need or are started by, which comes along. */
  along: { id: string; title: string }[];
  connections: string[];
  tables: string[];
  questions: Question[];
}

const PLACES = /(^|_)(path|file|files|folder|dir|directory|pattern|url|urls|uri|channels?|channel_ids?|channel_template|approver_allowlist|ping_users_on_post|escalate_slack_user|to|recipients|emails?|sheet|spreadsheet_id|bucket|repo|repository|query|search|topic|city|location)($|_)/i;
const NEVER = /(^|_)(asset_name|asset_key|asset_keys|asset_name_prefix|sensor_name|job_name|group_name|deps|kinds|tags|owners|metadata_key|partition\w*|engine|default_status)$|resource_key$|env_vars?$|^(description|steps|source|outputs|asset_selection)$/i;
const isPlain = (v: Json) => ['string', 'number', 'boolean'].includes(typeof v) || (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string'));

/** What picking these steps means: what comes along, and what every copy has to ask. */
export function planOf(project: Project, picked: string[]): Plan {
  const all = stepsOf(project);
  const steps = all.filter((s) => picked.includes(s.id) && !s.cannot);
  const component = new Map(project.components.map((c) => [c.id, c]));
  const boxes = new Set(all.map((s) => s.id));
  const inside = new Set(steps.map((s) => s.id));
  const makes = new Set(steps.flatMap((s) => s.makes));
  const everything = new Set(project.graph.nodes.map(keyOf));
  // The tools they look things up with.
  for (let more = [...inside]; more.length;) {
    const used = new Set(more.flatMap((id) => connectionsUsed(component.get(id)?.attributes)));
    more = project.components.filter((c) => !inside.has(c.id) && !boxes.has(c.id) && c.attributes?.mcp_server_resource_key && used.has(c.attributes.mcp_server_resource_key) && c.component_type.startsWith(LIBRARY)).map((c) => c.id);
    more.forEach((id) => inside.add(id));
  }
  // What starts or checks these steps and no others. A schedule is chosen again for each copy.
  const jobs = new Set(project.components.map((c) => c.attributes?.job_name).filter(Boolean).map(String));
  for (let found = true; found;) {
    found = false;
    const ownJobs = new Set([...inside].filter((id) => !boxes.has(id)).map((id) => component.get(id)?.attributes?.job_name).filter(Boolean));
    for (const c of project.components) {
      if (inside.has(c.id) || boxes.has(c.id) || idOf(c) === 'cron_schedule' || !c.component_type.startsWith(LIBRARY) || c.attributes?.mcp_server_resource_key) continue;
      const about = [...refersTo(c, new Set([...everything, ...(idOf(c) === 'asset_job' ? [] : jobs)]))];
      if (about.length && about.every((a) => makes.has(a) || ownJobs.has(a))) { inside.add(c.id); found = true; }
    }
  }
  const order = [...steps.map((s) => s.id), ...[...inside].filter((id) => !steps.some((s) => s.id === id))];
  const connections = new Set(order.flatMap((id) => connectionsUsed(component.get(id)?.attributes))
    .filter((k) => project.components.some((c) => !inside.has(c.id) && c.attributes?.resource_key === k)));
  const outside = new Set([...everything].filter((k) => !makes.has(k)));
  const tables = new Set(order.flatMap((id) => [...refersTo(component.get(id)!, outside)]));
  const questions = order.flatMap((id) => Object.entries(component.get(id)?.attributes ?? {})
    .filter(([k, v]) => isPlain(v) && v !== '' && !NEVER.test(k) && ![...(Array.isArray(v) ? v : [v])].some((x) => makes.has(x) || outside.has(x)))
    .map(([k]) => ({ step: id, setting: k, label: readable(k), suggested: PLACES.test(k) })));
  return {
    steps, connections: [...connections], tables: [...tables], questions,
    along: order.filter((id) => !steps.some((s) => s.id === id)).map((id) => ({ id, title: readable(component.get(id)?.attributes?.mcp_server_resource_key || id) })),
  };
}

const namesOf = (c: Component, makes: string[]): string[] => {
  const a = c.attributes ?? {};
  return [c.id, ...makes, ...[a.asset_name_prefix, a.asset_name, a.sensor_name, a.schedule_name, a.mcp_server_resource_key, a.dynamic_partitions_name, a.dynamic_partition_name, a.mcp_server_resource_key && a.resource_key, makes.length === 0 && idOf(c) === 'asset_job' && a.job_name]].filter(Boolean).map(String);
};

/** A place it writes to, with the copy's name in it. */
function apart(setting: string, value: Json): Json {
  if (typeof value !== 'string' || !value || value.includes('{')) return value;
  if (/(^|_)(table|table_name)$/.test(setting)) return value.replace(/[^.]+$/, (last) => `${NAME}_${last}`);
  const kind = pathFieldKind(setting, { type: 'string' });
  if (kind === 'directory') return `${value.replace(/[\\/]+$/, '')}/${NAME}`;
  return kind === 'file' ? value.replace(/[^\\/]+$/, (last) => `${NAME}_${last}`) : value;
}

/** The template itself. `ask`: "step.setting" of what was ticked. `version`: the library these steps work with. */
export function makeTemplate(project: Project, picked: string[], title: string, description: string, ask: Set<string>, version?: string | null): PipelineTemplate {
  const plan = planOf(project, picked);
  const component = new Map(project.components.map((c) => [c.id, c]));
  const makes = new Map(plan.steps.map((s) => [s.id, s.makes]));
  const names = new Set<string>(), library: Record<string, string> = {};
  const steps = [...plan.steps, ...plan.along].map(({ id }) => {
    const c = component.get(id)!, made = makes.get(id) ?? [];
    namesOf(c, made).forEach((n) => names.add(n));
    if (version) library[idOf(c)] = version;
    return { id, component: idOf(c), makes: made, settings: { ...c.attributes } as Attributes };
  });
  const reads = new Set(steps.filter((s) => refersTo(component.get(s.id)!, new Set([...names, ...plan.tables].filter((n) => !s.makes.includes(n)))).size).map((s) => s.id));
  for (const s of steps) if (s.makes.length && reads.has(s.id)) for (const [k, v] of Object.entries(s.settings)) if (!names.has(v)) s.settings[k] = apart(k, v);
  const many = steps.length > 1;
  const where = (key: string) => steps.find((s) => s.settings.resource_key === key);
  const fields: TemplateField[] = [
    ...plan.tables.map((t, i): TemplateField => ({ id: `table_${i}`, type: 'table', label: plan.tables.length > 1 ? `In place of ${readable(t)}` : 'Table to read', replaces: t, default: t, required: true })),
    ...plan.connections.map((k, i): TemplateField => ({ id: `connection_${i}`, type: 'connection', label: readable(k), replaces: k, default: k, required: true, ...(where(k) && { setting: `${where(k)!.id}.resource_key` }) })),
  ];
  const asked = plan.questions.filter((q) => ask.has(`${q.step}.${q.setting}`)).map((q, i): TemplateField => ({
    id: `answer_${i}`, setting: `${q.step}.${q.setting}`, default: steps.find((s) => s.id === q.step)!.settings[q.setting],
    label: many ? `${q.label} (${readable(q.step)})` : q.label, required: true,
  }));
  return {
    id: '', own: true, title: title.trim(), description: description.trim(), category: YOURS, name: title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'steps',
    needs: plan.connections.length ? `Your connection${plan.connections.length > 1 ? 's' : ''} for ${plan.connections.map(readable).join(', ')}` : 'Nothing else',
    shows: [...new Set(plan.steps.map((s) => s.title))].slice(0, 6), names: [...names], library, steps,
    form: [...(fields.length ? [{ title: 'What it uses', fields }] : []), ...(asked.length ? [{ title: 'What is different this time', fields: asked }] : [])],
  };
}

const same = (a: Json, b: Json): boolean => a === b || (typeof a === 'object' && a && b && typeof b === 'object'
  && Array.isArray(a) === Array.isArray(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => same(a[k], b[k])));

/** The template as this project gets it: a tool it already has is used, and only what it has is filled in. */
export function forProject(t: PipelineTemplate, project: Project): PipelineTemplate {
  if (!t.own) return t;
  const has = t.steps.filter((s) => !s.makes?.length && s.settings.mcp_server_resource_key && project.components.some((c) => idOf(c) === s.component && same(c.attributes, s.settings)));
  const gone = new Set(has.flatMap((s) => [s.id, s.settings.mcp_server_resource_key, s.settings.resource_key]));
  const tables = new Set(project.graph.nodes.map(keyOf)), connections = new Set(project.components.map((c) => c.attributes?.resource_key).filter(Boolean));
  return {
    ...t, steps: t.steps.filter((s) => !has.includes(s)), names: t.names?.filter((n) => !gone.has(n)),
    form: t.form.map((p) => ({ ...p, fields: p.fields.filter((f) => !has.some((s) => f.setting?.startsWith(`${s.id}.`) && !f.replaces))
      .map((f) => (f.replaces && !(f.type === 'table' ? tables : connections).has(f.replaces) ? { ...f, default: '' } : f)) })).filter((p) => p.fields.length),
  };
}

const withName = (v: Json, name: string): Json => (typeof v === 'string' ? v.split(NAME).join(name) : Array.isArray(v) ? v.map((x) => withName(x, name))
  : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withName(x, name)])) : v);
export const ownAnswer = (f: TemplateField, name: string): Json => withName(f.default ?? '', name);

/** The words all names start with go: the copy's own name takes their place. */
function namer(names: string[], name: string): (n: string) => string {
  const words = names.map((n) => n.split('_'));
  let shared = 0;
  while (words.length && words.every((w) => w.length > shared && w[shared] === words[0][shared])) shared++;
  return (n) => [name, ...n.split('_').slice(shared)].join('_').replace(/[^A-Za-z0-9_]/g, '_');
}

export function buildOwn(t: PipelineTemplate, answers: Record<string, Json>, name: string): BatchInstallItem[] {
  const fields = t.form.flatMap((p) => p.fields);
  const own = new Set(t.names), call = namer([...own], name);
  const other = new Map(fields.filter((f) => f.replaces).map((f) => [f.replaces!, String(answers[f.id] ?? '')]));
  const to = (n: string) => (own.has(n) ? call(n) : other.get(n) || undefined);
  return t.steps.map((s) => {
    const linked = refersTo({ id: s.id, component_type: s.component, attributes: s.settings }, new Set([...own, ...other.keys()].filter((n) => !s.makes?.includes(n))));
    const settings = withName(renamed(s.settings, to, [], isAgent(s.component), linked), name) as Attributes;
    for (const f of fields) {
      const [step, setting] = (f.setting ?? '').split('.');
      if (f.replaces || step !== s.id) continue;
      const v = answers[f.id];
      if (same(v, f.default) && !JSON.stringify(v ?? '').includes(NAME)) continue; // left as it was, with its names changed
      const given = Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : typeof v === 'string' ? v.trim() : v;
      if (given === '' || given === undefined || given === null || (Array.isArray(given) && !given.length)) delete settings[setting]; else settings[setting] = given;
    }
    if (s.makes?.length) settings.group_name = name;
    return { component_id: s.component, instance_name: call(s.id), attributes: settings, makes: (s.makes ?? []).map(call), ...(t.library?.[s.component] && { needs_version: t.library[s.component] }) };
  });
}
