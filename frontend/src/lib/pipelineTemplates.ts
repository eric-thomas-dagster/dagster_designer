/** Templates made of several steps, from the component library's designer_templates/pipelines.json: a short form, and the
 *  steps its answers go into. The format is described there; tests/test_designer_pipelines.py builds them the same way. */
import type { ModelChoice } from '@/components/KnowledgeFields';
import { withModel } from './agentFlow';
import { isOlder } from './agentLookups';
import { accountOf, type Components } from './aiAccount';
import { asksClaudeCode, CLAUDE_MODEL_SINCE, needsTools } from './claudeCodeModel';
import type { BatchInstallItem } from './installViaCli';
import { modelName } from './knowledgeStores';
import { buildOwn, ownAnswer } from './ownTemplates';
import { pathFieldKind } from './pathFields';
import bundled from './pipelineTemplates.json';
import { buildCron, type Cadence, type When } from './quickSchedule';
import { firstSentence } from './stepSettings';

type Json = any;
type Answers = Record<string, any>;
type Conditions = Record<string, unknown>;

export const FIELD_TYPES = ['text', 'long_text', 'number', 'yes_no', 'choice', 'list', 'file', 'folder', 'key', 'connection', 'accounts', 'one_way', 'table'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export interface TemplateField {
  id: string;
  label: string;
  /** "step.setting": the answer goes there, and that setting's own schema says what to show. */
  setting?: string;
  type?: FieldType;
  help?: string;
  default?: unknown;
  example?: unknown;
  required?: boolean;
  options?: { value: unknown; label: string }[];
  when?: Conditions;
  /** Takes the ID out of a pasted link. */
  find?: string;
  service?: string;
  /** For accounts: the sign-in they are (google_calendar_sign_in), how many it takes, and whether it has to be able to change things. */
  sign_in?: string;
  at_least?: number;
  changes?: boolean;
  /** In somebody's own template: the connection or table of the first project that this one takes the place of, everywhere. */
  replaces?: string;
  /** For one_way, where copies go: the accounts question it is about. */
  of?: string;
}
export interface TemplatePart { title: string; fields: TemplateField[] }
interface TemplateStep { id: string; component: string; when?: Conditions; ai?: boolean; /** Only when everything before it worked. */ last?: boolean; settings: Json; /** In somebody's own template: the assets it made. */ makes?: string[] }
export interface PipelineTemplate {
  id: string; title: string; description: string; category: string; words?: string; needs: string; name: string;
  shows: string[];
  schedule?: { cadence: Cadence; time: string; weekday?: number };
  watch?: TemplateWatch;
  /** "each": several tabs of a workbook can be picked, and each gets steps of its own. */
  tabs?: 'each';
  form: TemplatePart[];
  steps: TemplateStep[];
  /** By component: the library version these steps were written for. */
  library?: Record<string, string>;
  slackLayout?: MessageLayout;
  emailLayout?: MessageLayout;
  /** Made by somebody from steps they had (ownTemplates.ts). `names`: every name in it that a copy changes. */
  own?: boolean;
  names?: string[];
}
/** What can start it by itself: a new file in a folder, or a change in one file. */
export interface TemplateWatch {
  label: string;
  /** Only with these answers. */
  when?: Conditions;
  folder?: string; files?: string; recursive?: boolean;
  file?: string;
  /** "step.setting": every file gets a run of its own, and that setting holds its path. */
  each?: string;
}
/** How a message is written and laid out when it goes to Slack or by email, for libraries that can: other settings, and other words for the AI (Slack's, for both). */
export interface MessageLayout { since: string; settings: Record<string, Json>; words?: Record<string, string> }
interface SharedPart { form: TemplatePart[]; steps: TemplateStep[]; slack_layout?: MessageLayout; email_layout?: MessageLayout }
export interface PipelineTemplateFile {
  parts?: Record<string, SharedPart>;
  library?: Record<string, string>;
  templates: (PipelineTemplate & { use?: { part: string; with?: Record<string, Json> }[] })[];
}

const HOLE = /\{\{(\$?\w+)(?::(\w+))?(?:\|([^{}]*))?\}\}/g;
const ONLY_HOLE = new RegExp(`^${HOLE.source}$`);
const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || (typeof v === 'object' && Object.keys(v as object).length === 0);
const isObject = (v: unknown): v is Record<string, Json> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What a shared part leaves open, like which step it sends. */
function put(value: Json, own: Record<string, Json>): Json {
  if (Array.isArray(value)) return value.map((v) => put(v, own));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, put(v, own)]));
  if (typeof value !== 'string') return value;
  const whole = ONLY_HOLE.exec(value);
  if (whole && whole[1] in own) return own[whole[1]];
  return value.replace(/\{\{(\$\w+)\}\}/g, (all, name) => (name in own ? String(own[name]) : all));
}

const okFields = (form: unknown): form is TemplatePart[] => Array.isArray(form) && form.every((p) => p?.title && Array.isArray(p.fields)
  && p.fields.every((f: TemplateField) => f?.id && f.label && (f.setting || f.type) && (!f.type || FIELD_TYPES.includes(f.type))));

/** The ones this version of Designer can show: a newer library may ask in ways it doesn't know yet. */
export function readPipelineTemplates(file: PipelineTemplateFile | null | undefined): PipelineTemplate[] {
  const seen = new Set<string>();
  return (Array.isArray(file?.templates) ? file.templates : []).flatMap((t) => {
    if (!t?.id || !t.title || !t.name || !Array.isArray(t.steps) || seen.has(t.id)) return [];
    const { use = [], ...rest } = t;
    const shared = use.map((u) => {
      const part = file?.parts?.[u.part];
      return part && { slack: part.slack_layout, email: part.email_layout, form: part.form, steps: put(part.steps, Object.fromEntries(Object.entries(u.with ?? {}).map(([k, v]) => [`$${k}`, v]))) as TemplateStep[] };
    });
    if (shared.some((s) => !s)) return [];
    const form = [...(t.form ?? []), ...shared.flatMap((s) => s!.form)];
    const steps = [...t.steps, ...shared.flatMap((s) => s!.steps)];
    if (!okFields(form) || !steps.every((s) => s?.id && s.component && isObject(s.settings))) return [];
    seen.add(t.id);
    return [{ ...rest, description: t.description ?? '', category: t.category || 'More', needs: t.needs || 'An AI key', shows: Array.isArray(t.shows) ? t.shows : [], form, steps, library: file?.library, slackLayout: shared.find((s) => s!.slack)?.slack, emailLayout: shared.find((s) => s!.email)?.email }];
  });
}
export const PIPELINE_TEMPLATES = readPipelineTemplates(bundled as unknown as PipelineTemplateFile);

const slug = (v: unknown) => String(v).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'value';
const FIT: Record<string, (v: unknown) => string> = {
  url: (v) => encodeURIComponent(String(v)),
  id: slug,
  folder: (v) => String(v).replace(/[\\/]+$/, '').replace(/\\/g, '/'),
};

/** A setting with its {{holes}} filled in. One that is only a hole keeps the answer's own type. */
export function fillIn(value: Json, known: Answers): Json {
  if (Array.isArray(value)) return value.flatMap((v) => (isObject(v) && '$each' in v ? fillIn(v, known) : [fillIn(v, known)]));
  if (isObject(value)) {
    const list = (of: Json): Json[] => { const l = fillIn(of, known); return Array.isArray(l) ? l : []; };
    if ('$join' in value) return list(value.$join).join(',');
    if ('$count' in value) return list(value.$count).length;
    if ('$each' in value) {
      const items = list(value.$each).map((item) => ({ ...known, item }));
      return 'key' in value ? Object.fromEntries(items.map((k) => [fillIn(value.key, k), fillIn(value.make, k)])) : items.map((k) => fillIn(value.make, k));
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [fillIn(k, known), fillIn(v, known)]));
  }
  if (typeof value !== 'string') return value;
  const one = (name: string, how?: string, otherwise?: string) => (isEmpty(known[name]) ? otherwise ?? '' : how && FIT[how] ? FIT[how](known[name]) : known[name]);
  const whole = ONLY_HOLE.exec(value);
  // A list nobody filled in stays a list: '' in its place kept a step from loading.
  if (whole) return Array.isArray(known[whole[1]]) && whole[3] === undefined && isEmpty(known[whole[1]]) ? [] : one(whole[1], whole[2], whole[3]);
  return value.replace(HOLE, (_, name, how, otherwise) => { const v = one(name, how, otherwise); return Array.isArray(v) ? v.join(', ') : String(v); });
}

export const isShown = (when: Conditions | undefined, answers: Answers): boolean =>
  Object.entries(when ?? {}).every(([k, v]) => (Array.isArray(v) ? v : [v]).includes(answers[k]));

const fieldsOf = (t: PipelineTemplate) => t.form.flatMap((p) => p.fields);

/** What the form starts with. */
export const firstAnswers = (t: PipelineTemplate, name: string): Answers => t.own ? Object.fromEntries(fieldsOf(t).map((f) => [f.id, ownAnswer(f, name)]))
  : Object.fromEntries(fieldsOf(t).map((f) => [f.id, isEmpty(f.default) ? (['list', 'accounts', 'one_way'].includes(f.type ?? '') ? [] : '') : fillIn(f.default, { name })]));

/** An answer as the steps get it: without empty lines and spaces around it, and only the ID of a pasted link. */
function clean(f: TemplateField, v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x.trim() : x)).filter((x) => !isEmpty(x));
  if (typeof v !== 'string') return v;
  const text = v.trim();
  const found = f.find ? new RegExp(f.find).exec(text) : null;
  return found ? found.slice(1).find(Boolean) ?? text : text;
}

/** The first thing still to fill in. */
export function whatIsMissing(t: PipelineTemplate, answers: Answers): string | null {
  const f = fieldsOf(t).find((x) => x.required && isShown(x.when, answers) && isEmpty(clean(x, answers[x.id])));
  if (f) return `Still to fill in: ${f.label.replace(/[?:]$/, '')}.`;
  const few = fieldsOf(t).find((x) => x.at_least && isShown(x.when, answers) && answers[x.id]?.length > 0 && answers[x.id].length < x.at_least);
  if (few) return `${few.label.replace(/[?:]$/, '')}: choose at least ${few.at_least}.`;
  return isPerFile(t, answers) && !watchedPlace(t, answers) ? 'Choose a folder on this computer or in cloud storage.' : null;
}

/** Which way copies go: the one account that gets them, or nothing for both ways. One that isn't ticked any more doesn't count. */
export const wayOf = (f: TemplateField, answers: Answers): string[] => (answers[f.id] ?? []).filter((n: string) => (answers[f.of ?? ''] ?? []).includes(n));
/** Its choices, once there are two accounts to choose between. */
export function waysOf(f: TemplateField, answers: Answers): { value: string[]; label: string }[] {
  const names: string[] = answers[f.of ?? ''] ?? [];
  if (names.length < 2) return [];
  return [{ value: [], label: 'Both ways' }, ...names.map((to) => ({
    value: [to], label: `Only from ${names.length === 2 ? names.find((n) => n !== to) : 'the others'} to ${to}`,
  }))];
}

const knownFrom = (t: PipelineTemplate, answers: Answers, name: string): Answers =>
  ({ name, ...Object.fromEntries(fieldsOf(t).map((f) => [f.id, isShown(f.when, answers) ? clean(f, f.type === 'one_way' ? wayOf(f, answers) : answers[f.id]) : null])) });

/** Whether every file gets a run of its own. Those steps only ever run for a file. */
export const isPerFile = (t: PipelineTemplate, answers: Answers) => !!t.watch?.each && isShown(t.watch.when, answers);

export const isBucket = (v: unknown): v is string => typeof v === 'string' && /^(s3a?|gs|gcs|az|abfss?):\/\/[^/\s]+/i.test(v.trim());

/** The folder and the files to look at, on this computer or in cloud storage. None when there is nothing to look at. */
export function watchedPlace(t: PipelineTemplate, answers: Answers): { folder: string; files: string } | null {
  const w = t.watch;
  if (!w || !isShown(w.when, answers)) return null;
  const path = String(fillIn(w.file ?? w.folder, knownFrom(t, answers, ''))).replace(/\\/g, '/');
  if (!path || (path.includes('://') && !isBucket(path))) return null;
  if (!w.file) return { folder: path.replace(/(?<=[^:/])\/+$/, ''), files: w.files ?? '.*' };
  const cut = path.lastIndexOf('/');
  return { folder: cut < 0 ? '.' : path.slice(0, cut) || '/', files: `^${path.slice(cut + 1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$` };
}

/** What starts the steps when a file arrives or changes. */
export function buildWatch(t: PipelineTemplate, answers: Answers, name: string, steps: BatchInstallItem[]): BatchInstallItem[] {
  const place = watchedPlace(t, answers);
  if (!place) return [];
  const item = (component_id: string, instance_name: string, attributes: Record<string, Json>) =>
    ({ component_id, instance_name, ...(t.library?.[component_id] && { needs_version: t.library[component_id] }), attributes });
  return [
    item('asset_job', `${name}_job`, { job_name: `${name}_job`, asset_keys: steps.flatMap(assetsOf) }),
    item('filesystem_monitor', `${name}_new_files`, {
      sensor_name: `${name}_new_files`, directory_path: place.folder, file_pattern: place.files, job_name: `${name}_job`,
      minimum_interval_seconds: 30, min_age_seconds: 5, track_each_file: true, recursive: !!t.watch!.recursive, default_status: 'running',
      ...(isPerFile(t, answers)
        ? { partition_mode: 'dynamic_partition', partition_key_template: '{file_name}', dynamic_partitions_name: `${name}_files` }
        : { batch_into_one_run: true }),
    }),
  ];
}

/** The steps to add, in order. */
export function buildPipeline(t: PipelineTemplate, answers: Answers, name: string, model: ModelChoice, components: Components): BatchInstallItem[] {
  if (t.own) return buildOwn(t, answers, name);
  const fields = fieldsOf(t);
  const known = knownFrom(t, answers, name);
  const made: BatchInstallItem[] = [];
  const perFile = isPerFile(t, answers) ? { place: watchedPlace(t, answers), step: t.watch!.each!.split('.') } : null;
  for (const s of t.steps.filter((x) => isShown(x.when, answers))) {
    let settings = fillIn(s.settings, known) as Record<string, Json>;
    for (const f of fields) {
      const [step, setting] = (f.setting ?? '').split('.');
      if (step === s.id && isShown(f.when, answers)) settings[setting] = known[f.id];
    }
    const agent = s.component === 'agentic_pipeline';
    if (agent) settings = withModel({ ...settings, asset_name_prefix: name }, model);
    else settings.asset_name = `${name}_${s.id}`;
    if (s.ai && !agent) settings = { ...settings, model: modelName(model.provider, model.model.trim()), ...accountOf(components, model) };
    settings.group_name = name;
    if (perFile) {
      Object.assign(settings, { partition_type: 'dynamic', dynamic_partition_name: `${name}_files` });
      if (perFile.step[0] === s.id) settings[perFile.step[1]] = `${perFile.place?.folder ?? ''}/{partition_key}`;
    }
    if (s.last) settings.deps = made.flatMap(assetsOf);
    const own = t.library?.[s.component];
    const since = asksClaudeCode(settings) && (!own || isOlder(own, CLAUDE_MODEL_SINCE)) ? CLAUDE_MODEL_SINCE : own;
    made.push({ component_id: s.component, instance_name: `${name}_${s.id}`, ...(since && { needs_version: since }), attributes: Object.fromEntries(Object.entries(settings).filter(([, v]) => !isEmpty(v))) });
  }
  return made;
}

/** Its message for Slack or email with headings, named links and a link to the run. One that goes anywhere else stays as it is. */
export function withLayout(items: BatchInstallItem[], t: PipelineTemplate, latest: string | null | undefined): BatchInstallItem[] {
  const known = (how: MessageLayout | undefined) => (how && latest && !isOlder(latest, how.since) ? how : undefined);
  const layouts: Record<string, MessageLayout | undefined> = { slack_message_send: known(t.slackLayout), smtp_send_asset: known(t.emailLayout) };
  if (!items.some((i) => layouts[i.component_id])) return items;
  const said = (v: Json): Json => {
    if (typeof v === 'string') return Object.entries(t.slackLayout?.words ?? {}).reduce((text, [from, to]) => text.split(from).join(to), v);
    return Array.isArray(v) ? v.map(said) : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, said(x)])) : v;
  };
  return items.map((i) => {
    const how = layouts[i.component_id];
    return how
      ? { ...i, needs_version: i.needs_version && !isOlder(i.needs_version, how.since) ? i.needs_version : how.since, attributes: { ...i.attributes, ...(fillIn(how.settings as Json, { name: i.attributes.group_name }) as Record<string, Json>) } }
      : { ...i, attributes: said(i.attributes as Json) as Record<string, Json> };
  });
}

export const usesAi = (t: PipelineTemplate) => t.steps.some((s) => s.ai);
/** Whether the Claude Code on this computer can do all of its AI steps. */
export const claudeCan = (t: PipelineTemplate) => usesAi(t) && !t.steps.some((s) => needsTools(s.settings));

/** The step that runs it by itself. */
export const buildSchedule = (name: string, when: When, timezone: string, steps: BatchInstallItem[]): BatchInstallItem => ({
  component_id: 'cron_schedule', instance_name: `${name}_schedule`,
  attributes: { schedule_name: `${name}_schedule`, cron_expression: buildCron(when), asset_keys: steps.flatMap(assetsOf), execution_timezone: timezone, default_status: 'RUNNING' },
});
/** What a step makes: an agent makes one thing for each of its own steps that it keeps. */
export const assetsOf = (s: BatchInstallItem): string[] =>
  s.makes ?? (['cron_schedule', 'asset_job', 'filesystem_monitor'].includes(s.component_id) ? [] : s.component_id === 'agentic_pipeline' ? (s.attributes.outputs?.assets ?? []).map((id: string) => `${s.attributes.asset_name_prefix}_${id}`) : [s.attributes.asset_name]);

/** The components whose settings the form asks about right now: a template for many apps only needs the one picked. */
export const askedAbout = (t: PipelineTemplate, answers: Answers): string[] =>
  [...new Set(fieldsOf(t).filter((f) => f.setting && isShown(f.when, answers)).flatMap((f) => t.steps.filter((s) => s.id === f.setting!.split('.')[0]).map((s) => s.component)))];

/** What to show for a question: what the template says, and for the rest what the component's own schema says. */
export function shapeOf(f: TemplateField, t: PipelineTemplate, schemas: Record<string, Record<string, Json>>) {
  const [step, setting] = (f.setting ?? '').split('.');
  const schema: Json = schemas[t.steps.find((s) => s.id === step)?.component ?? '']?.[setting] ?? {};
  const path = f.setting ? pathFieldKind(setting, schema) : null;
  const wanted = schema['x-dagster-resource-type'];
  const type: FieldType = f.type ?? (Array.isArray(wanted) || setting === 'resource_key' ? 'connection'
    : Array.isArray(schema.enum) || f.options ? 'choice'
      : schema.type === 'array' ? 'list'
        : schema.type === 'integer' || schema.type === 'number' ? 'number'
          : schema.type === 'boolean' ? 'yes_no'
            : /env_var/.test(setting ?? '') ? 'key'
              : path === 'directory' ? 'folder' : path === 'file' ? 'file'
                : schema['ui:widget'] === 'textarea' ? 'long_text' : 'text');
  return {
    type, setting, schema,
    options: f.options ?? ((schema.enum ?? []) as unknown[]).map((v) => ({ value: v, label: String(v) })),
    help: f.help ?? firstSentence(schema.description),
    wanted: Array.isArray(wanted) ? wanted.map(String) : undefined,
    service: typeof schema['x-dagster-resource-service'] === 'string' ? schema['x-dagster-resource-service'] : undefined,
  };
}

const ENDINGS = /^(slack_message_send|msteams_message_send|smtp_send_asset|notion_brief_page|dataframe_to_\w+|google_sheets_row_upsert)$/;
/** What to show when it has run: the text or table itself, and not that it was sent or saved. */
export function resultOf(steps: BatchInstallItem[], name: string): string {
  const last = steps.filter((s) => !s.makes || s.makes.length).pop();
  if (!last) return '';
  if (steps.some((s) => s.instance_name === `${name}_message`)) return `${name}_message`;
  return ENDINGS.test(last.component_id) ? last.attributes.upstream_asset_key ?? assetsOf(last)[0] : assetsOf(last).slice(-1)[0];
}
