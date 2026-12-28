/**
 * A pipeline is some steps that run together, and what starts them. In the project it is one job plus a component for each
 * schedule or trigger, all of them pointing at that job by its name.
 */
import { scheduleName } from './runName';
import type { BatchInstallItem } from './installViaCli';
import { extractComponentId } from './componentId';
import { readable } from './agentFlow';
import { resultName } from './runResult';
import { layoutLeftToRight } from './graphLayout';
import { buildCron, describeWhen, isValidCron, whenOf, type PickableAsset, type When } from './quickSchedule';

export type Start =
  | { kind: 'time'; when: When; timezone: string }
  | { kind: 'files'; folder: string; files: string }
  | { kind: 'after'; steps: string[] };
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
  return { title: 'After another step', detail: s.steps.length ? names(s.steps) : 'Choose a step' };
}

export function whatIsWrong(s: Start, picked: string[]): string | null {
  if (s.kind === 'time') return s.when.cadence === 'custom' && !isValidCron(s.when.cron) ? describeWhen(s.when) : null;
  if (s.kind === 'files') return !s.folder.trim() ? 'Choose the folder to watch.' : s.folder.includes('://') ? 'Choose a folder on this computer.' : null;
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
  return { component_id: 'asset_to_job_trigger_sensor', instance_name: name, attributes: {
    sensor_name: name, monitored_selection: s.steps, job_name: job, minimum_interval_seconds: 30, default_status: 'running' } };
}

const ENDING: Record<StartKind, string> = { time: 'schedule', files: 'new_files', after: 'after' };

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
  return a.sensor_name && a.job_name ? String(a.job_name) : null;
};

/** What starts it, read back from a schedule or trigger in the project. Null for a kind this can't say much about. */
export function startOf(c: Piece): Start | null {
  const a = c.attributes ?? {};
  switch (kindOf(c)) {
    case 'cron_schedule': return a.cron_expression ? { kind: 'time', when: whenOf(String(a.cron_expression)), timezone: String(a.execution_timezone || a.timezone || 'UTC') } : null;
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
export const jobPiece = (project: Project, job: string): Piece | undefined =>
  project.components.find((c) => kindOf(c) === 'asset_job' && c.attributes?.job_name === job);

/** The component behind a row in the list: what to change, or remove. */
export function pieceOf(project: Project, category: string, name: string): Piece | undefined {
  if (category === 'schedule') return project.components.find((c) => c.attributes?.schedule_name === name);
  if (category === 'sensor') return project.components.find((c) => c.attributes?.sensor_name === name);
  if (category !== 'job') return undefined;
  // A schedule with steps of its own makes the job it runs.
  return jobPiece(project, name) ?? project.components.find((c) => kindOf(c) === 'cron_schedule' && !c.attributes?.existing_job_name
    && (c.attributes?.job_name || `${c.attributes?.schedule_name}_job`) === name);
}

/** A pipeline in words. A schedule's own job is called after the schedule. */
export const pipelineName = (job: string): string => scheduleName(job.replace(/(?<=.)_job$/, ''));

/** The schedules and triggers behind a pipeline in the list, by the name Dagster gives them. A schedule with steps of its own is its own starter. */
export function startsOf(project: Project, job: string): Array<{ kind: 'schedule' | 'sensor'; name: string; title: string; detail: string }> {
  const piece = pieceOf(project, 'job', job);
  const starters = !piece ? [] : kindOf(piece) === 'asset_job' ? startersOf(project, job) : [piece];
  return starters.map((c) => {
    const a = c.attributes ?? {}; const s = startOf(c);
    return { kind: a.schedule_name ? 'schedule' : 'sensor', name: String(a.schedule_name ?? a.sensor_name), ...(s ? sayStart(s) : { title: readable(String(a.sensor_name ?? c.id)), detail: '' }) };
  });
}

const stepsRun = (a: Settings) => [...new Set([...list(a.asset_keys), ...list(a.asset_check_keys).map((k) => k.slice(0, k.lastIndexOf(':')))])];

export interface Shown { starts: Array<{ title: string; detail: string }>; keys: string[]; /** It only checks these, it doesn't make them. */ checksOnly: boolean; /** Steps it waits for. */ after: string[] }

/** What a schedule, trigger or pipeline in the list does: what starts it and which steps run. Null when the project can't say. */
export function whatItDoes(project: Project, category: string, item: { name: string } & Settings): Shown | null {
  const say = (c: Piece) => { const s = startOf(c); return s ? sayStart(s) : { title: readable(String(c.attributes?.sensor_name ?? c.id)), detail: '' }; };
  const show = (starters: Piece[], a: Settings): Shown | null => {
    const keys = stepsRun(a);
    if (!keys.length) return null;
    return { starts: starters.map(say), keys, checksOnly: !list(a.asset_keys).length, after: starters.flatMap((c) => { const s = startOf(c); return s?.kind === 'after' ? s.steps : []; }) };
  };
  const piece = pieceOf(project, category, item.name);
  if (piece) {
    const job = category === 'job' ? (kindOf(piece) === 'asset_job' ? item.name : null) : startsJob(piece);
    return job ? show(category === 'job' ? startersOf(project, job) : [piece], jobPiece(project, job)?.attributes ?? {}) : show([piece], piece.attributes ?? {});
  }
  const keys = list(item.asset_keys ?? item.selection ?? item.attributes?.asset_keys);
  const cron = item.cron_schedule ?? item.cron;
  return keys.length ? { starts: cron ? [sayStart({ kind: 'time', when: whenOf(String(cron)), timezone: String(item.timezone ?? 'UTC') })] : [], keys, checksOnly: false, after: [] } : null;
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
export interface PictureBox { id: string; kind: 'start' | 'step' | 'near'; title: string; detail: string; key?: string; x: number; y: number }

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
