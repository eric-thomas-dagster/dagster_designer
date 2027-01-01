/**
 * A pipeline is some steps that run together, and what starts them. In the project it is one job plus a component for each
 * schedule or trigger, all of them pointing at that job by its name.
 */
import { approvalPart, scheduleName } from './runName';
import type { BatchInstallItem } from './installViaCli';
import { extractComponentId } from './componentId';
import { readable } from './agentFlow';
import { resultName } from './runResult';
import { layoutLeftToRight } from './graphLayout';
import type { Automation, CommunityTemplate } from '@/services/api';
import { buildCron, describeWhen, isValidCron, SANDBOX_LOCATION, whenOf, type PickableAsset, type When } from './quickSchedule';

export type Start =
  | { kind: 'time'; when: When; timezone: string }
  | { kind: 'files'; folder: string; files: string }
  | { kind: 'after'; steps: string[] }
  /** Any other trigger in the library, with the settings its own form gave. */
  | { kind: 'other'; component_id: string; title: string; attributes: Settings };
export type StartKind = Start['kind'];

type Settings = Record<string, any>;
interface Piece { id: string; component_type: string; attributes?: Settings }
export interface Project { components: Piece[]; graph?: { nodes: any[]; edges: any[] } | null }

/** The kinds of file people drop in a folder. The value is what the library matches a file's name with. */
export const FILE_KINDS = [
  { label: 'Any file', files: '.*' },
  { label: 'Spreadsheets and CSV', files: '(?i)\\.(csv|tsv|xlsx?|ods)$' },
  { label: 'PDFs and documents', files: '(?i)\\.(pdf|docx?|txt|md)$' },
  { label: 'Pictures', files: '(?i)\\.(jpe?g|png|webp|gif)$' },
  { label: 'Video and audio', files: '(?i)\\.(mp4|mov|mkv|webm|mp3|wav|m4a)$' },
  { label: 'JSON and Parquet', files: '(?i)\\.(jsonl?|parquet)$' },
];

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
const names = (keys: string[]) => keys.length <= 2 ? keys.map(resultName).join(' and ') : `${resultName(keys[0])} and ${keys.length - 1} more`;

/** What starts it, as a short title and the rest of the sentence. */
export function sayStart(s: Start): { title: string; detail: string } {
  if (s.kind === 'time') return { title: describeWhen(s.when).replace(/^Runs /, '').replace('Monday to Friday', 'weekdays').replace(/^./, (c) => c.toUpperCase()), detail: s.timezone };
  if (s.kind === 'files') return { title: 'When a file arrives', detail: s.folder ? `in ${s.folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop()}` : 'Choose a folder' };
  if (s.kind === 'other') return { title: s.title, detail: aboutOther(s.attributes) };
  return { title: 'After another step', detail: s.steps.length ? names(s.steps) : 'Choose a step' };
}

export function whatIsWrong(s: Start, picked: string[]): string | null {
  if (s.kind === 'time') return s.when.cadence === 'custom' && !isValidCron(s.when.cron) ? describeWhen(s.when) : null;
  if (s.kind === 'files') return !s.folder.trim() ? 'Choose the folder to watch.' : s.folder.includes('://') ? 'Choose a folder on this computer.' : null;
  if (s.kind === 'other') return null; // its own form doesn't close until it is filled in
  if (!s.steps.length) return 'Choose which step it waits for.';
  const own = s.steps.find((k) => picked.includes(k));
  // It would start itself again every time it finished.
  return own ? `It can't wait for ${resultName(own)}, which is one of its own steps.` : null;
}

/** What one way of starting adds to the project. */
function startItem(s: Start, job: string, name: string): BatchInstallItem {
  if (s.kind === 'time') {
    return { component_id: 'cron_schedule', instance_name: name, needs_version: '0.10.209', attributes: {
      schedule_name: name, cron_expression: buildCron(s.when), execution_timezone: s.timezone || 'UTC', existing_job_name: job, default_status: 'RUNNING' } };
  }
  if (s.kind === 'files') {
    return { component_id: 'filesystem_monitor', instance_name: name, needs_version: '0.10.302', attributes: {
      sensor_name: name, directory_path: s.folder.trim().replace(/\\/g, '/').replace(/(?<=[^:/])\/+$/, ''), file_pattern: s.files, job_name: job,
      minimum_interval_seconds: 30, min_age_seconds: 5, track_each_file: true, batch_into_one_run: true, default_status: 'running' } };
  }
  if (s.kind === 'other') {
    const settings = Object.fromEntries(Object.entries(s.attributes).filter(([k]) => !settledFields(s.component_id).includes(k)));
    return { component_id: s.component_id, instance_name: name, needs_version: '0.10.306', attributes: {
      ...settings, sensor_name: name, [jobField(s.component_id)]: job, default_status: 'running' } };
  }
  return { component_id: 'asset_to_job_trigger_sensor', instance_name: name, attributes: {
    sensor_name: name, monitored_selection: s.steps, job_name: job, minimum_interval_seconds: 30, default_status: 'running' } };
}

/** The setting that names the job to start. A few triggers use `job_name` for the other tool's own job. */
const JOB_FIELD: Record<string, string> = { matillion_job_sensor: 'job_name_dagster', doris_routine_load_sensor: 'job_name_target', mlflow_experiment_sensor: 'target_job',
  mlflow_model_sensor: 'target_job', victoriametrics_cardinality_sensor: 'target_job_name' };
const jobField = (id: string) => JOB_FIELD[id] ?? 'job_name';
/** What the pipeline settles for a trigger, so its form doesn't ask. */
export const settledFields = (id: string): string[] => ['sensor_name', jobField(id), 'asset_keys', 'default_status'];

/** The settings that say which queue, folder or table it is about, the most telling first. */
const TELLING = ['topic', 'queue_name', 'queue_url', 'stream_name', 'subscription', 'eventhub_name', 'table_name', 'bucket_name', 'container_name', 'library_name', 'remote_path', 'url', 'feed_url',
  'repo', 'github_repo', 'channel_id', 'jql', 'sobject', 'mailbox', 'model_name', 'task_name', 'flow_name', 'table'];
const aboutOther = (a: Settings): string => { const k = TELLING.find((f) => typeof a[f] === 'string' && a[f]); return k ? String(a[k]) : ''; };

const PLAIN = new Set('Message Messages Arrives Email Webhook File Files Event Events Happens Row Rows New Has Table Change Changes Finishes Job Issue Matches Record Records Is Added Run Runs Ready Feed Entry Web Address Branch Database Ticket Deployment Workflow Flow Sync Task Stops Process Report Loads Incident Orchestration Model Too Many Series Local Step Start My Says So Range Partitions Up A An The Of In'.split(' '));
/** A title from the library as a sentence: "When a Kafka message arrives". */
export const asSentence = (title: string): string => title.split(' ').map((w, i, all) => (i && PLAIN.has(w) && !/^(Grid|Hubs|Mesh)$/.test(all[i + 1] ?? '') ? w.toLowerCase() : w)).join(' ');

export type Catalog = CommunityTemplate[];
const inCatalog = (c: Piece, catalog: Catalog = []) => {
  const cls = c.component_type.split('.').pop();
  return catalog.find((t) => t.component_type?.split('.').pop() === cls);
};

export interface OtherStart { component_id: string; component_type: string; title: string; about: string; group: string; find: string }
/** Two have a button of their own. The webhook one only reads a file: nothing receives the webhook unless somebody also runs a web server for it, which Dagster+ can't. */
const NOT_OFFERED = new Set(['filesystem_monitor', 'asset_to_job_trigger_sensor', 'webhook_inbox_sensor']);
const GROUPS: Array<[string, RegExp]> = [
  ['Messages and email', /message|email|event hubs|event grid|event mesh|kinesis/i],
  ['Files online', /file arrives|file changes/i],
  ['Databases', /\brows?\b/i],
  ['When another tool is done', /finishes|stops|is ready|is added|runs$|loads/i],
];
export const OTHER_GROUPS = [...GROUPS.map(([g]) => g), 'Apps and websites'];

/** The library's other triggers that can start a pipeline. Its alerts, and the ones that start an agent, are for something else. */
export function otherStarts(catalog: Catalog): OtherStart[] {
  return catalog.filter((t) => t.category === 'sensor' && t.component_type && /^When /.test(t.name) && !/ an agent$|^When someone |^When a range of partitions/i.test(t.name) && !NOT_OFFERED.has(t.id))
    .map((t) => ({ component_id: t.id, component_type: t.component_type!, title: asSentence(t.name), about: t.summary ?? '', group: GROUPS.find(([, re]) => re.test(t.name))?.[0] ?? 'Apps and websites',
      find: [t.name, t.id.replace(/_/g, ' '), t.vendor, t.summary, ...(t.tags ?? []), ...(t.keywords ?? [])].filter(Boolean).join(' ').toLowerCase() }))
    .sort((a, b) => OTHER_GROUPS.indexOf(a.group) - OTHER_GROUPS.indexOf(b.group) || a.title.localeCompare(b.title));
}

const every = (seconds: number) => (seconds < 90 ? `${seconds} seconds` : seconds < 5400 ? `${Math.round(seconds / 60)} minutes` : `${Math.round(seconds / 3600)} hours`);

/** What starts it, from what Dagster knows, for a trigger the project can't say more about: written in Python, or on Dagster+. */
export function sayAutomation(a: Automation): { title: string; detail: string } {
  if (a.kind === 'schedule') return a.cron ? sayStart({ kind: 'time', when: whenOf(a.cron), timezone: a.timezone ?? 'UTC' }) : { title: 'At a time', detail: '' };
  const looks = a.looks_every_seconds ? `looks every ${every(a.looks_every_seconds)}` : '';
  switch (a.type) {
    case 'ASSET': case 'MULTI_ASSET': return { title: 'After another step', detail: a.watches?.length ? names(a.watches) : '' };
    case 'RUN_STATUS': return { title: 'When a run ends or changes', detail: '' };
    case 'AUTOMATION': case 'AUTO_MATERIALIZE': return { title: "When a step's own rule says so", detail: 'such as when what it reads is new' };
    case 'FRESHNESS_POLICY': return { title: 'When a step is out of date', detail: '' };
    default: {
      const own = approvalPart(a.name);
      return { title: own ? (own.does === 'look' ? 'When an answer starts to wait' : 'When you approve or reject') : 'When something it watches changes', detail: looks };
    }
  }
}

const ENDING: Record<StartKind, string> = { time: 'schedule', files: 'new_files', after: 'after', other: 'trigger' };

/** A schedule that keeps a result for each day or week runs on the clock of those, and ignores its other time zone. */
const zoneField = (a: Settings) => (a.partition_type ? 'partition_timezone' : 'execution_timezone');

/** The settings to change on a schedule or trigger that is there already, and the ones to take out. Only what the form shows: the rest stays as it was. */
export function changedSettings(c: Piece, s: Start): { attributes: Settings; remove: string[] } {
  const all = startItem(s, '', '').attributes as Settings;
  const zone = zoneField(c.attributes ?? {});
  if (s.kind === 'time') all[zone] = all.execution_timezone;
  const shown = { time: ['cron_expression', zone], files: ['directory_path', 'file_pattern'], after: ['monitored_selection'], other: Object.keys(all).filter((k) => !settledFields(s.kind === 'other' ? s.component_id : '').includes(k)) }[s.kind];
  const now = c.attributes ?? {};
  return {
    attributes: Object.fromEntries(shown.filter((k) => JSON.stringify(all[k]) !== JSON.stringify(now[k])).map((k) => [k, all[k]])),
    remove: s.kind === 'other' ? Object.keys(now).filter((k) => !shown.includes(k) && !settledFields(s.component_id).includes(k)) : [],
  };
}

/** The components for these ways of starting a job, with names nothing else has. */
export function startItems(job: string, starts: Start[], taken: Set<string>): BatchInstallItem[] {
  const used = new Set(taken);
  return starts.map((s) => {
    const base = `${job}_${ENDING[s.kind]}`;
    let name = base;
    for (let i = 2; used.has(name); i++) name = `${base}_${i}`;
    used.add(name);
    return startItem(s, job, name);
  });
}

export function pipelineItems(job: string, about: string, keys: string[], starts: Start[], taken: Set<string>): BatchInstallItem[] {
  return [
    { component_id: 'asset_job', instance_name: job, attributes: { job_name: job, asset_keys: keys, ...(about.trim() && { description: about.trim() }) } },
    ...startItems(job, starts, taken),
  ];
}

const kindOf = (c: Piece) => extractComponentId(c.component_type);
/** The job a schedule or trigger starts, when that job is a piece of its own. */
const startsJob = (c: Piece): string | null => {
  const a = c.attributes ?? {};
  if (kindOf(c) === 'cron_schedule') return a.existing_job_name || null;
  const job = a[jobField(kindOf(c))];
  return a.sensor_name && typeof job === 'string' && job ? job : null;
};

/** What starts it, read back from a schedule or trigger in the project. Null for a kind this can't say much about. */
export function startOf(c: Piece): Start | null {
  const a = c.attributes ?? {};
  switch (kindOf(c)) {
    case 'cron_schedule': return a.cron_expression ? { kind: 'time', when: whenOf(String(a.cron_expression)), timezone: String(a[zoneField(a)] || a.timezone || 'UTC') } : null;
    case 'filesystem_monitor': return { kind: 'files', folder: String(a.directory_path ?? ''), files: String(a.file_pattern ?? '.*') };
    case 'asset_to_job_trigger_sensor': {
      // One step may be saved as its name. Anything else in words picks steps by a rule.
      const s = a.monitored_selection;
      return Array.isArray(s) || /^[\w/.-]+$/.test(String(s ?? '')) ? { kind: 'after', steps: list(s) } : null;
    }
    default: return null;
  }
}

/** The schedules and triggers that start a job. */
export const startersOf = (project: Project, job: string): Piece[] => project.components.filter((c) => startsJob(c) === job);
/** The component that is a job of tasks: commands and functions that save no data of their own. */
export const taskJob = (project: Project, job: string): Piece | undefined =>
  project.components.find((c) => kindOf(c) === 'task_graph_job' && c.attributes?.job_name === job);
export const taskJobs = (project: Project): Piece[] => project.components.filter((c) => kindOf(c) === 'task_graph_job' && c.attributes?.job_name);
export const jobPiece = (project: Project, job: string): Piece | undefined =>
  project.components.find((c) => kindOf(c) === 'asset_job' && c.attributes?.job_name === job);

const madeJob = (c: Piece): string | null => (kindOf(c) === 'cron_schedule' && !c.attributes?.existing_job_name && c.attributes?.schedule_name
  ? String(c.attributes.job_name || `${c.attributes.schedule_name}_job`) : null);
/** The jobs that schedules with steps of their own make. The project's files say so, long before Dagster has loaded them. */
export const jobsOfSchedules = (project: Project): string[] => project.components.flatMap((c) => madeJob(c) ?? []);

/** The component behind a row in the list: what to change, or remove. */
export function pieceOf(project: Project, category: string, name: string): Piece | undefined {
  if (category === 'schedule') return project.components.find((c) => c.attributes?.schedule_name === name);
  if (category === 'sensor') return project.components.find((c) => c.attributes?.sensor_name === name);
  if (category !== 'job') return undefined;
  // A schedule with steps of its own makes the job it runs.
  return jobPiece(project, name) ?? taskJob(project, name) ?? project.components.find((c) => madeJob(c) === name);
}

/** A pipeline in words. A schedule's own job is called after the schedule. */
export const pipelineName = (job: string): string => scheduleName(job.replace(/(?<=.)_job$/, ''));

/** What starts it, in words, from its settings in the project. */
export function sayPiece(c: Piece, catalog?: Catalog): { title: string; detail: string } {
  const s = startOf(c);
  if (s) return sayStart(s);
  const a = c.attributes ?? {}; const known = inCatalog(c, catalog);
  return known && /^When /.test(known.name) ? { title: asSentence(known.name), detail: aboutOther(a) } : { title: readable(String(a.sensor_name ?? c.id)), detail: '' };
}

/** What Dagster knows besides the project's own files: the schedules and triggers it has loaded, and the library's names for things. */
export interface Known { automations?: Automation[]; catalog?: Catalog; /** Only from this code location, on Dagster+. */ location?: string }
const here = (k: Known) => (k.automations ?? []).filter((a) => !k.location || a.code_location === k.location);

/** The schedules and triggers behind a pipeline in the list, by the name Dagster gives them. A schedule with steps of its own is its own starter. */
export function startsOf(project: Project, job: string, known: Known = {}): Array<{ kind: 'schedule' | 'sensor'; name: string; title: string; detail: string }> {
  const piece = pieceOf(project, 'job', job);
  const starters = !piece ? [] : [...(['asset_job', 'task_graph_job'].includes(kindOf(piece)) ? [] : [piece]), ...startersOf(project, job)];
  const cron = piece && kindOf(piece) === 'task_graph_job' && piece.attributes?.cron_schedule;
  const own: ReturnType<typeof startsOf> = cron ? [{ kind: 'schedule', name: `${job}_schedule`, ...sayStart({ kind: 'time', when: whenOf(String(cron)), timezone: String(piece.attributes!.execution_timezone || 'UTC') }) }] : [];
  for (const c of starters) {
    const a = c.attributes ?? {};
    own.push({ kind: a.schedule_name ? 'schedule' as const : 'sensor' as const, name: String(a.schedule_name ?? a.sensor_name), ...sayPiece(c, known.catalog) });
  }
  // Ones written in Python, and everything on Dagster+, are only known to Dagster.
  const more = here(known).filter((a) => a.jobs?.includes(job) && !own.some((o) => o.kind === a.kind && o.name === a.name)).map((a) => ({ kind: a.kind, name: a.name, ...sayAutomation(a) }));
  return [...own, ...more];
}

/** The pipeline behind a row in the list, when the pipeline form can change it. */
export function pipelineOf(project: Project, category: string, name: string): string | null {
  const piece = pieceOf(project, category, name);
  if (!piece || kindOf(piece) === 'task_graph_job') return null;
  if (category === 'job') return name;
  const job = startsJob(piece);
  if (job) return jobPiece(project, job) ? job : null;
  return madeJob(piece);
}

/** Every named check in the project, as "table:check". */
export const checksIn = (project: Project): string[] => project.components.filter((c) => kindOf(c) === 'enhanced_data_quality_checks')
  .flatMap((c) => Object.entries((c.attributes?.assets ?? {}) as Settings).flatMap(([asset, kinds]) => Object.values(kinds ?? {})
    .flatMap((entries) => (Array.isArray(entries) ? entries : [])).filter((e) => e?.name).map((e) => `${asset}:${e.name}`)));

const stepsRun = (a: Settings) => [...new Set([...list(a.asset_keys), ...list(a.asset_check_keys).map((k) => k.slice(0, k.lastIndexOf(':')))])];

export interface Shown { starts: Array<{ title: string; detail: string }>; keys: string[]; /** It only checks these, it doesn't make them. */ checksOnly: boolean; /** Steps it waits for. */ after: string[] }

/** What a schedule, trigger or pipeline in the list does: what starts it and which steps run. Null when the project can't say. */
export function whatItDoes(project: Project, category: string, item: { name: string } & Settings, known: Known = {}): Shown | null {
  const say = (c: Piece) => sayPiece(c, known.catalog);
  const show = (starters: Piece[], a: Settings): Shown | null => {
    const keys = stepsRun(a);
    if (!keys.length) return null;
    return { starts: starters.map(say), keys, checksOnly: !list(a.asset_keys).length, after: starters.flatMap((c) => { const s = startOf(c); return s?.kind === 'after' ? s.steps : []; }) };
  };
  const piece = pieceOf(project, category, item.name);
  if (piece) {
    const job = category === 'job' ? (kindOf(piece) === 'asset_job' ? item.name : null) : startsJob(piece);
    return job ? show(category === 'job' ? startersOf(project, job) : [piece], jobPiece(project, job)?.attributes ?? {}) : show([piece, ...(category === 'job' ? startersOf(project, item.name) : [])], piece.attributes ?? {});
  }
  const it = category === 'job' ? undefined : here(known).find((a) => a.kind === category && a.name === item.name);
  const byJob = category === 'job' ? here(known).filter((a) => a.jobs?.includes(item.name)) : it ? [it] : [];
  const own = list(item.asset_keys ?? item.selection ?? item.attributes?.asset_keys);
  const keys = own.length ? own : it?.steps ?? [];
  if (byJob.length) return keys.length ? { starts: byJob.map(sayAutomation), keys, checksOnly: false, after: byJob.flatMap((a) => a.watches ?? []) } : null;
  const cron = item.cron_schedule ?? item.cron;
  return keys.length ? { starts: cron ? [sayStart({ kind: 'time', when: whenOf(String(cron)), timezone: String(item.timezone ?? 'UTC') })] : [], keys, checksOnly: false, after: [] } : null;
}

const locationOf = (n: any): string => String(n.data?.code_location || n.data?.location_name || '');

/** On Dagster+, the code locations with something to run. A pipeline lives in one of them. */
export const placesOf = (project: Project): string[] =>
  [...new Set((project.graph?.nodes ?? []).filter((n) => n.data?.asset_key && n.data?.is_materializable !== false && !n.data?.is_external).map(locationOf))].filter((l) => l && l !== SANDBOX_LOCATION).sort();

/** The project as one code location sees it. The sandbox's steps aren't on the map, so they come from outside. */
export function inPlace<P extends Project>(project: P, place: string, sandbox: string[] = []): P {
  const nodes = place === SANDBOX_LOCATION
    ? sandbox.map((key) => ({ id: `${SANDBOX_LOCATION}::${key}`, node_kind: 'asset', data: { asset_key: key, label: key, group_name: 'sandbox', code_location: SANDBOX_LOCATION } }))
    : (project.graph?.nodes ?? []).filter((n) => locationOf(n) === place && n.data?.is_materializable !== false && !n.data?.is_external);
  const ids = new Set(nodes.map((n) => n.id));
  return { ...project, graph: { ...project.graph, nodes, edges: (project.graph?.edges ?? []).filter((e) => ids.has(e.source) && ids.has(e.target)) } };
}

/** Everything in the project that can be run, for picking. */
export function runnableSteps(project: Project): PickableAsset[] {
  const seen = new Set<string>();
  return (project.graph?.nodes ?? []).flatMap((n) => {
    const d = n.data ?? {};
    const key = String(d.asset_key || '');
    if (!key || d.is_executable === false || seen.has(key)) return [];
    seen.add(key);
    return [{ key, group: String(d.group_name || 'default'), location: '' }];
  }).sort((a, b) => a.group.localeCompare(b.group) || a.key.localeCompare(b.key));
}

export const BOX = { width: 200, height: 52 };
export interface PictureBox { id: string; kind: 'start' | 'step' | 'near' | 'task'; title: string; detail: string; key?: string; /** What is out of the ordinary about a task. */ marks?: string[]; x: number; y: number }

/** Boxes and lines, left to right: what starts it, its steps, and with `near`, the steps right next to them that could be added. */
export function drawPipeline(project: Project, shown: Pick<Shown, 'starts' | 'keys'>, near = false): { boxes: PictureBox[]; lines: Array<{ source: string; target: string; near: boolean }> } {
  const nodes = project.graph?.nodes ?? [];
  const keyOf = new Map(nodes.map((n) => [String(n.id), String(n.data?.asset_key || n.id)]));
  const groupOf = new Map(nodes.map((n) => [String(n.data?.asset_key || n.id), String(n.data?.group_name || '')]));
  const runs = new Set(nodes.filter((n) => n.data?.is_executable !== false).map((n) => String(n.data?.asset_key || n.id)));
  const all = (project.graph?.edges ?? []).map((e) => ({ source: keyOf.get(String(e.source)) ?? String(e.source), target: keyOf.get(String(e.target)) ?? String(e.target) }));
  const picked = new Set(shown.keys);
  const around = new Set(near ? all.flatMap((e) => (picked.has(e.source) !== picked.has(e.target) ? [picked.has(e.source) ? e.target : e.source] : [])).filter((k) => runs.has(k)) : []);
  const has = (k: string) => picked.has(k) || around.has(k);
  const lines = all.filter((e) => has(e.source) && has(e.target) && (picked.has(e.source) || picked.has(e.target)))
    .map((e) => ({ source: `step:${e.source}`, target: `step:${e.target}`, near: !picked.has(e.source) || !picked.has(e.target) }));
  const fed = new Set(all.filter((e) => picked.has(e.source)).map((e) => e.target));
  const first = shown.keys.filter((k) => !fed.has(k));
  shown.starts.forEach((_, i) => (first.length ? first : shown.keys.slice(0, 1)).forEach((k) => lines.push({ source: `start:${i}`, target: `step:${k}`, near: false })));
  const boxes: Omit<PictureBox, 'x' | 'y'>[] = [
    ...shown.starts.map((s, i) => ({ id: `start:${i}`, kind: 'start' as const, ...s })),
    ...[...shown.keys, ...around].map((k) => ({ id: `step:${k}`, kind: picked.has(k) ? 'step' as const : 'near' as const, title: resultName(k), detail: groupOf.get(k) ?? '', key: k })),
  ];
  const at = layoutLeftToRight(boxes.map((b) => ({ id: b.id, group: 'all', ...BOX })), lines, undefined, 56);
  return { boxes: boxes.map((b) => ({ ...b, ...(at.get(b.id) ?? { x: 0, y: 0 }) })), lines };
}
