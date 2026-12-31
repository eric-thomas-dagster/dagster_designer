/** Where a template's files are: a table that is already in the project, or a bucket, so it isn't tied to this computer. */
import type { BatchInstallItem } from './installViaCli';
import { ioIncompatibility } from './ioCompat';
import { isShown, type PipelineTemplate, type TemplateField } from './pipelineTemplates';

type Answers = Record<string, any>;

/** The library version whose file steps take a storage connection. */
export const BUCKET_SINCE = '0.10.336';
export const BUCKETS = ['S3Resource', 'S3BucketResource', 'MinIOResource', 'GCSResource', 'GcsObjectResource', 'GcsBucketResource', 'AdlsResource'];
export const isBucket = (v: unknown): v is string => typeof v === 'string' && /^(s3a?|gs|gcs|az|abfss?):\/\/[^/\s]+/i.test(v.trim());

const FROM = 'asset://';
/** An answer that is a table of this project, in place of a file. */
export const fromProject = (asset: string) => FROM + asset;
/** Whether a table of the project was asked for, chosen yet or not. */
export const isFromProject = (v: unknown) => typeof v === 'string' && v.startsWith(FROM);
export const projectAsset = (v: unknown) => (typeof v === 'string' && v.startsWith(FROM) ? v.slice(FROM.length) : '');

const OPENS_BUCKETS = ['file_ingestion', 'file_lister', 'object_store_copy_asset'];
const SAVES_TABLES = ['dataframe_to_excel', 'dataframe_to_csv'];
/** These cost money for each thing they make, and leave out what is in their folder already. */
const PAYS_ONCE = ['gemini_image_generation', 'veo_video_generation', 'gemini_music_generation'];

const componentOf = (t: PipelineTemplate, f: TemplateField) => t.steps.find((s) => s.id === f.setting?.split('.')[0])?.component;
/** Whether it asks for a table, which can also be one of the project's. */
export const asksForTable = (t: PipelineTemplate, f: TemplateField) => /\.file_path$/.test(f.setting ?? '') && componentOf(t, f) === 'file_ingestion';

/** Whether every step that gets this file or folder can open a bucket. */
export function canBeInBucket(t: PipelineTemplate, f: TemplateField): boolean {
  if (/output|save|^to_/.test(`${f.id} ${f.setting ?? ''}`)) return false;
  const used = new RegExp(`\\{\\{${f.id}\\b`);
  const by = t.steps.filter((s) => f.setting?.split('.')[0] === s.id || used.test(JSON.stringify(s.settings))).map((s) => s.component);
  return by.length > 0 && by.every((c) => OPENS_BUCKETS.includes(c));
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
  const p = path.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return /^([a-z]:|\/|~|\.\.)/i.test(p) ? p.split('/').pop()! : p.replace(/^(\.\/)+/, '');
};

/** The steps with a storage connection, and with what they make kept in `into` when that is an address. */
export function inBucket(items: BatchInstallItem[], name: string, into: string, connection: string): BatchInstallItem[] {
  const base = isBucket(into) ? into.trim().replace(/\/+$/, '') : '';
  const own = items.map((i) => {
    const a = { ...i.attributes };
    if (base && SAVES_TABLES.includes(i.component_id) && isPlain(a.file_path)) a.file_path = `${base}/${nameIn(a.file_path)}`;
    if (base && isPlain(a.remember_answers_in)) a.remember_answers_in = `${base}/${nameIn(a.remember_answers_in)}`;
    const opens = [a.file_path, a.path, a.source_url, a.dest_url, a.archive_url, a.remember_answers_in].some(isBucket);
    if (!opens) return base ? { ...i, attributes: a } : i;
    return { ...i, attributes: { ...a, ...(connection && { bucket_resource_key: connection }) }, needs_version: BUCKET_SINCE };
  });
  if (!base) return own;
  // The programs that make pictures, sound, video and pages write to a folder, so that one is copied.
  const folders = [...new Set(own.map(folderOf).filter(Boolean))];
  return folders.reduce((all, folder, n) => {
    const makers = all.filter((i) => folderOf(i) === folder), end = folders.length > 1 ? `_${n + 1}` : '';
    const copy = (step: string, description: string, settings: Record<string, any>): BatchInstallItem => ({
      component_id: 'object_store_copy_asset', instance_name: `${name}_${step}${end}`, needs_version: BUCKET_SINCE,
      attributes: { asset_name: `${name}_${step}${end}`, group_name: makers[0].attributes.group_name, description, wildcard: '*', recursive: true, ...settings, ...(connection && { bucket_resource_key: connection }) },
    });
    const there = `${base}/${nameIn(folder)}`;
    const save = copy('saved', 'Puts what was made in cloud storage.', { source_url: folder, dest_url: there, mode: 'sync', delete_extra: false, deps: makers.map((i) => i.attributes.asset_name) });
    if (!makers.some((i) => PAYS_ONCE.includes(i.component_id))) return [...all, save];
    const before = copy('earlier', 'Brings back what was made before, so nothing is made and paid for twice.', { source_url: there, dest_url: folder });
    const first = all.indexOf(makers[0]);
    const after = all.map((i) => (makers.includes(i) ? { ...i, needs_version: BUCKET_SINCE, attributes: { ...i.attributes, deps: [...new Set([...(i.attributes.deps ?? []), before.attributes.asset_name])] } } : i));
    return [...after.slice(0, first), before, ...after.slice(first), save];
  }, own);
}
