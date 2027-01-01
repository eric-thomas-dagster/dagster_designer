/** Where a template's files are: a table that is already in the project, or a bucket, so it isn't tied to this computer. */
import type { BatchInstallItem } from './installViaCli';
import { toId } from './agentFlow';
import { ioIncompatibility } from './ioCompat';
import { isBucket, isShown, type PipelineTemplate, type TemplateField } from './pipelineTemplates';

type Answers = Record<string, any>;

/** The library version whose file steps take a storage connection. */
export const BUCKET_SINCE = '0.10.336';
export const BUCKETS = ['S3Resource', 'S3BucketResource', 'MinIOResource', 'GCSResource', 'GcsObjectResource', 'GcsBucketResource', 'AdlsResource'];
/** And the one where a new file in cloud storage starts a pipeline, and CSV files are read from there. */
export const WATCH_SINCE = '0.10.347';
export { isBucket };

const FROM = 'asset://';
/** An answer that is a table of this project, in place of a file. */
export const fromProject = (asset: string) => FROM + asset;
/** Whether a table of the project was asked for, chosen yet or not. */
export const isFromProject = (v: unknown) => typeof v === 'string' && v.startsWith(FROM);
export const projectAsset = (v: unknown) => (typeof v === 'string' && v.startsWith(FROM) ? v.slice(FROM.length) : '');

const OPENS_BUCKETS = ['file_ingestion', 'file_lister', 'object_store_copy_asset'];
const OPENS_THEM_LATER = ['filesystem_monitor', 'dataframe_from_csv'];
const sinceOf = (component: string) => (OPENS_THEM_LATER.includes(component) ? WATCH_SINCE : BUCKET_SINCE);
const SAVES_TABLES = ['dataframe_to_excel', 'dataframe_to_csv'];
/** These cost money for each thing they make, and leave out what is in their folder already. */
const PAYS_ONCE = ['gemini_image_generation', 'veo_video_generation', 'gemini_music_generation'];

/** Whether it needs what it made before: to leave that out, or to add to it. */
const needsBefore = (i: BatchInstallItem) => PAYS_ONCE.includes(i.component_id) || (i.component_id === 'static_site' && i.attributes.site_type === 'blog' && i.attributes.keep_posts !== false);

const componentOf = (t: PipelineTemplate, f: TemplateField) => t.steps.find((s) => s.id === f.setting?.split('.')[0])?.component;
/** Whether it asks for a table, which can also be one of the project's. */
export const asksForTable = (t: PipelineTemplate, f: TemplateField) => /\.file_path$/.test(f.setting ?? '') && componentOf(t, f) === 'file_ingestion';

export const isInput = (f: TemplateField) => !/output|save|^to_/.test(`${f.id} ${f.setting ?? ''}`);
/** Whether every step that gets this file or folder can open a bucket. `watches`: with a library that can also watch one. */
export function canBeInBucket(t: PipelineTemplate, f: TemplateField, watches = true): boolean {
  if (!isInput(f)) return false;
  const used = new RegExp(`\\{\\{${f.id}\\b`);
  const each = t.watch?.each && used.test(t.watch.folder ?? '') ? t.watch.each.split('.')[0] : null;
  if (each && !watches) return false;
  const by = t.steps.filter((s) => s.id === each || f.setting?.split('.')[0] === s.id || used.test(JSON.stringify(s.settings))).map((s) => s.component);
  return by.length > 0 && by.every((c) => OPENS_BUCKETS.includes(c) || (watches && OPENS_THEM_LATER.includes(c)));
}

/** The assets of the project that hold a table, as far as is known. */
export const tablesOf = (nodes: Array<{ id: string; type?: string; node_kind?: string; data?: any }> | undefined): string[] =>
  (nodes ?? []).filter((n) => (n.node_kind === 'asset' || n.type === 'asset')
    && ['', 'any', 'dataframe'].includes(String(n.data?.io_output_type ?? '').trim().toLowerCase())
    && !ioIncompatibility(n.data ?? {}, { io_input_type: 'dataframe' }))
    .map((n) => String(n.data?.asset_key || n.id)).sort();

function swap(value: any, from: string, to: string): any {
  if (value === from) return to;
  if (Array.isArray(value)) return value.map((v) => swap(v, from, to));
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swap(v, from, to)])) : value;
}
/** Without the steps that would read a file, when a table of the project is used: what comes after reads that table. */
export const readFromProject = (items: BatchInstallItem[]): BatchInstallItem[] =>
  items.filter((i) => projectAsset(i.attributes.file_path)).reduce(
    (all, i) => all.filter((x) => x !== i && x.instance_name !== i.instance_name).map((x) => ({ ...x, attributes: swap(x.attributes, i.attributes.asset_name, projectAsset(i.attributes.file_path)) })), items);

const isPlain = (v: unknown): v is string => typeof v === 'string' && !!v && !v.includes('://');
const folderOf = (i: BatchInstallItem) => (isPlain(i.attributes.output_dir) ? i.attributes.output_dir : '');
/** Whether it makes files, or keeps answers in one. */
export const keepsFiles = (items: BatchInstallItem[]) => items.some((i) => folderOf(i) || isPlain(i.attributes.remember_answers_in) || (SAVES_TABLES.includes(i.component_id) && isPlain(i.attributes.file_path)));
/** Whether the answers to its questions about files are in a bucket. */
export const readsBucket = (t: PipelineTemplate, answers: Answers) => t.form.flatMap((p) => p.fields).some((f) => isShown(f.when, answers) && isBucket(answers[f.id]));

/** Its name in the bucket: a path of this computer is only its last part there. */
const nameIn = (path: string) => {
  const p = path.trim().replace(/^\{\{\s*project_root\s*\}\}[\\/]*/, '').replace(/\\/g, '/').replace(/\/+$/, '');
  return /^([a-z]:|\/|~|\.\.)/i.test(p) ? p.split('/').pop()! : p.replace(/^(\.\/)+/, '');
};

/** The steps with a storage connection, and with what they make kept in `into` when that is an address. */
export function inBucket(items: BatchInstallItem[], name: string, into: string, connection: string): BatchInstallItem[] {
  const base = isBucket(into) ? into.trim().replace(/\/+$/, '') : '';
  const own = items.map((i) => {
    const a = { ...i.attributes };
    if (base && SAVES_TABLES.includes(i.component_id) && isPlain(a.file_path)) a.file_path = `${base}/${nameIn(a.file_path)}`;
    if (base && isPlain(a.remember_answers_in)) a.remember_answers_in = `${base}/${nameIn(a.remember_answers_in)}`;
    const opens = [a.directory_path, a.file_path, a.path, a.source_url, a.dest_url, a.archive_url, a.remember_answers_in].some(isBucket);
    if (!opens) return base ? { ...i, attributes: a } : i;
    return { ...i, attributes: { ...a, ...(connection && { bucket_resource_key: connection }) }, needs_version: sinceOf(i.component_id) };
  });
  if (!base) return own;
  // The programs that make pictures, sound, video and pages write to a folder, so that one is copied.
  // A folder inside another one goes along with that one.
  const all = [...new Set(own.map(folderOf).filter(Boolean))], inside = (f: string, of: string) => f !== of && f.startsWith(`${of.replace(/[\\/]+$/, '')}/`);
  const folders = all.filter((f) => !all.some((o) => inside(f, o)));
  return folders.reduce((all, folder, n) => {
    const makers = all.filter((i) => folderOf(i) === folder || inside(folderOf(i), folder)), end = folders.length > 1 ? `_${n + 1}` : '';
    const { partition_type, dynamic_partition_name } = makers[0].attributes;
    const perFile = partition_type === 'dynamic' ? { partition_type, dynamic_partition_name } : {};
    const copy = (step: string, description: string, settings: Record<string, any>): BatchInstallItem => ({
      component_id: 'object_store_copy_asset', instance_name: `${name}_${step}${end}`, needs_version: BUCKET_SINCE,
      attributes: { asset_name: `${name}_${step}${end}`, group_name: makers[0].attributes.group_name, description, wildcard: '*', recursive: true, ...perFile, ...settings, ...(connection && { bucket_resource_key: connection }) },
    });
    const there = `${base}/${nameIn(folder)}`;
    const save = copy('saved', 'Puts what was made in cloud storage.', { source_url: folder, dest_url: there, mode: 'sync', delete_extra: false, deps: makers.map((i) => i.attributes.asset_name) });
    if (!makers.some(needsBefore)) return [...all, save];
    const before = copy('earlier', makers[0].component_id === 'static_site' ? 'Brings back the site as it was, so new posts are added to it.' : 'Brings back what was made before, so nothing is made and paid for twice.', { source_url: there, dest_url: folder });
    const first = all.indexOf(makers[0]);
    const after = all.map((i) => (makers.includes(i) ? { ...i, needs_version: BUCKET_SINCE, attributes: { ...i.attributes, deps: [...new Set([...(i.attributes.deps ?? []), before.attributes.asset_name])] } } : i));
    return [...after.slice(0, first), before, ...after.slice(first), save];
  }, own);
}

/** Where this project keeps files already, to suggest it again. */
export function storageOf(components: Array<{ attributes?: Record<string, any> }>): { address: string; connection: string } | null {
  for (const { attributes: a = {} } of [...components].reverse()) {
    const at = [a.remember_answers_in, a.dest_url, a.file_path].find(isBucket)?.trim().replace(/\/+$/, '');
    if (!at || typeof a.bucket_resource_key !== 'string') continue;
    const up = at.replace(a.remember_answers_in ? /(\/\.answers)?\/[^/]+$/ : /\/[^/]+$/, '');
    return { address: isBucket(up) ? up : at, connection: a.bucket_resource_key };
  }
  return null;
}

type Made = { id: string; component_type: string; attributes: Record<string, any> };
const idOf = (type: string) => type.split('.').pop()!.replace(/Component$/, '').replace(/(?<=[a-z0-9])(?=[A-Z])/g, '_').toLowerCase();

/** What to change and add so that what these steps of a project make is kept in cloud storage. `steps`: the ones it is for. */
export function moveOnline(components: Made[], steps: string[], address: string, connection: string): { changes: Record<string, Record<string, any>>; items: BatchInstallItem[] } {
  const base = address.trim().replace(/\/+$/, ''), changes: Record<string, Record<string, any>> = {};
  const change = (id: string, settings: Record<string, any>) => { changes[id] = { ...changes[id], ...settings }; };
  const wanted = components.filter((c) => steps.includes(c.id) && c.component_type.startsWith('dagster_community_components.'));
  const groups = new Map<string, BatchInstallItem[]>();
  for (const c of wanted) {
    const group = String(c.attributes.group_name || c.id);
    groups.set(group, [...groups.get(group) ?? [], { component_id: idOf(c.component_type), instance_name: c.id, attributes: c.attributes }]);
  }
  const items: BatchInstallItem[] = [], used = new Set(components.flatMap((c) => [c.id, c.attributes.asset_name])), names = new Map<string, string>();
  for (const [group, own] of groups) {
    // Two pipelines can each have a file of the same name.
    const keeps = (i: BatchInstallItem) => [i.attributes.output_dir, i.attributes.remember_answers_in, SAVES_TABLES.includes(i.component_id) && i.attributes.file_path].filter(isPlain);
    const clash = own.some((i) => keeps(i).some((p) => names.has(nameIn(p)) && names.get(nameIn(p)) !== p));
    own.flatMap(keeps).forEach((p) => names.set(nameIn(p), p));
    let name = toId(group);
    while ([...used].some((u) => typeof u === 'string' && /^(saved|earlier)(_\d+)?$/.test(u.slice(name.length + 1)) && u.startsWith(`${name}_`))) name += '_online';
    for (const i of inBucket(own, name, clash ? `${base}/${name}` : base, connection)) {
      const before = own.find((o) => o.instance_name === i.instance_name);
      if (!before) { items.push(i); used.add(i.instance_name); continue; }
      const different = Object.fromEntries(Object.entries(i.attributes).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(before.attributes[k])));
      if (Object.keys(different).length) change(i.instance_name, different);
    }
  }
  // An approval is asked in one step and answered in another, so the same folder gets the same place in both.
  for (const c of wanted) {
    const at = (v: unknown) => (isPlain(v) ? `${base}/${nameIn(v)}` : v), key = connection && { bucket_resource_key: connection };
    if (isPlain(c.attributes.approval_dir)) change(c.id, { approval_dir: at(c.attributes.approval_dir), ...key });
    if (Array.isArray(c.attributes.steps) && c.attributes.steps.some((s: any) => s?.op === 'approve' && isPlain(s.approval_dir))) {
      change(c.id, { steps: c.attributes.steps.map((s: any) => (s?.op === 'approve' && isPlain(s.approval_dir) ? { ...s, approval_dir: at(s.approval_dir) } : s)), ...key });
    }
  }
  // What starts the steps starts the copies too.
  const added = (made: string[]) => items.filter((i) => (i.attributes.deps ?? []).some((d: string) => made.includes(d))
    || wanted.some((c) => made.includes(c.attributes.asset_name) && (changes[c.id]?.deps ?? []).includes(i.attributes.asset_name))).map((i) => i.attributes.asset_name);
  for (const c of components) {
    if (!/\.(AssetJob|CronSchedule)\w*Component$/.test(c.component_type) || !Array.isArray(c.attributes.asset_keys)) continue;
    const more = added(c.attributes.asset_keys).filter((a) => !c.attributes.asset_keys.includes(a));
    if (more.length) change(c.id, { asset_keys: [...c.attributes.asset_keys, ...more] });
  }
  return { changes, items };
}
