/**
 * Which schema-form fields hold a file or folder path, and whether a value
 * points at this computer rather than cloud storage.
 *
 * Used by every schema-driven form (component config modal, ingestion
 * wizard, nested object fields, the inline property panel) to put a Browse
 * button next to path fields and a short note under paths that only exist
 * on this machine: a pipeline reading one can only run here, never in
 * Dagster+.
 */

export type PathFieldKind = 'file' | 'directory';

export type FileFilter = { name: string; extensions: string[] };

/** The note shown under a path field whose value is on this computer. */
export const LOCAL_FILE_NOTICE =
  'This file is on this computer, where Dagster+ can’t reach it. Publishing offers to copy it into your project. If it changes often, put the file in cloud storage (S3, Google Cloud Storage, Azure) and give its address, such as s3://my-bucket/file.csv.';

type Schema = Record<string, any> | null | undefined;

const FILE_HINTS = new Set(['file', 'file-path', 'filepath', 'file_path', 'path']);
const DIRECTORY_HINTS = new Set(['directory', 'directory-path', 'dir', 'folder', 'folder-path', 'directory_path']);

/** Name parts that mean the path is somewhere else: a URL, a bucket, a JSON pointer, a Python import. */
const NOT_LOCAL_TOKENS = new Set([
  'url', 'uri', 'urls', 'endpoint', 'api', 'http', 'https', 'route', 'jsonpath', 'xpath',
  's3', 'gcs', 'gs', 'azure', 'abfs', 'abfss', 'adls', 'blob', 'bucket', 'remote', 'sftp', 'ftp', 'hdfs',
  'module', 'import', 'python', 'class', 'function', 'env', 'display',
]);
/** Whole names that end in _path but are not file system paths. */
const NOT_LOCAL_NAMES = new Set(['json_path', 'record_path', 'base_path']);
/** Names that end in _path but mean a folder. */
const DIRECTORY_NAMES = new Set(['project_path', 'repo_path', 'repository_path', 'root_path', 'workspace_path', 'root']);

/** A string-shaped schema (or one whose type isn't declared), and not a list of choices. */
function isStringish(schema: Schema): boolean {
  if (!schema) return true;
  if (Array.isArray(schema.enum) && schema.enum.length) return false;
  const t = schema.type;
  if (t === undefined) {
    const variants = schema.anyOf ?? schema.oneOf;
    if (Array.isArray(variants)) return variants.some((v: any) => v?.type === 'string');
    return true;
  }
  if (Array.isArray(t)) return t.includes('string');
  return t === 'string';
}

function hintOf(schema: Schema): string | undefined {
  if (!schema) return undefined;
  for (const key of ['x-dagster-widget', 'ui:widget', 'format']) {
    const v = schema[key];
    if (typeof v === 'string' && v.trim()) return v.trim().toLowerCase();
  }
  const variants = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(variants)) {
    for (const v of variants) {
      if (typeof v?.format === 'string') return v.format.toLowerCase();
    }
  }
  return undefined;
}

/**
 * 'file' or 'directory' when a field holds a path, else null.
 * A schema hint (`x-dagster-widget`, `ui:widget` or `format`: file-path,
 * directory-path, path, folder...) decides first; any other hint means
 * "not a path". Without one, the field name decides: `*_dir`, `directory`,
 * `*_folder` are folders; `path`, `file`, `*_path`, `*_file` are files,
 * unless the name says it is a URL, bucket key, JSON path or similar.
 */
export function pathFieldKind(name: string, schema?: Schema): PathFieldKind | null {
  if (!isStringish(schema)) return null;

  const hint = hintOf(schema);
  if (hint) {
    if (DIRECTORY_HINTS.has(hint)) return 'directory';
    if (FILE_HINTS.has(hint)) return 'file';
    // Some other declared widget/format (uri, email, date, cron, password...) is not a path.
    return null;
  }

  const lower = name.trim().toLowerCase();
  if (!lower || NOT_LOCAL_NAMES.has(lower)) return null;
  const tokens = lower.split(/[_\-.\s]+/).filter(Boolean);
  if (tokens.some((t) => NOT_LOCAL_TOKENS.has(t))) return null;

  if (DIRECTORY_NAMES.has(lower)) return 'directory';
  const last = tokens[tokens.length - 1];
  const prev = tokens[tokens.length - 2];
  if (last === 'dir' || last === 'directory' || last === 'folder' || last === 'dirs') return 'directory';
  if (last === 'path' && (prev === 'dir' || prev === 'directory' || prev === 'folder')) return 'directory';
  if (last === 'path' || last === 'file' || last === 'filepath') return 'file';
  return null;
}

const FORMAT_FILTERS: Array<{ words: RegExp; filter: FileFilter }> = [
  { words: /\bcsv\b/, filter: { name: 'CSV', extensions: ['csv'] } },
  { words: /\btsv\b/, filter: { name: 'TSV', extensions: ['tsv'] } },
  { words: /\bparquet\b/, filter: { name: 'Parquet', extensions: ['parquet'] } },
  { words: /\bjsonl\b|\bndjson\b/, filter: { name: 'JSON Lines', extensions: ['jsonl', 'ndjson'] } },
  { words: /\bjson\b/, filter: { name: 'JSON', extensions: ['json'] } },
  { words: /\bxlsx\b|\bxls\b|\bexcel\b/, filter: { name: 'Excel', extensions: ['xlsx', 'xls'] } },
  { words: /\byaml\b|\byml\b/, filter: { name: 'YAML', extensions: ['yaml', 'yml'] } },
  { words: /\bsql\b/, filter: { name: 'SQL', extensions: ['sql'] } },
  { words: /\bxml\b/, filter: { name: 'XML', extensions: ['xml'] } },
  { words: /\bpdf\b/, filter: { name: 'PDF', extensions: ['pdf'] } },
];

/**
 * File-type filters for the picker, from the field: an explicit
 * `x-dagster-file-extensions` list wins; otherwise file formats named in
 * the field name, title or description (csv, parquet, json, xlsx...).
 * An "All files" entry is always last so any file can still be chosen.
 * Undefined when nothing is known: the picker then shows every file.
 */
export function fileFiltersFor(name: string, schema?: Schema): FileFilter[] | undefined {
  const explicit = schema?.['x-dagster-file-extensions'];
  const all: FileFilter = { name: 'All files', extensions: ['*'] };
  if (Array.isArray(explicit) && explicit.length) {
    const extensions = explicit.map((e: unknown) => String(e).replace(/^\*?\./, '').toLowerCase()).filter(Boolean);
    if (extensions.length) return [{ name: extensions.map((e) => e.toUpperCase()).join(', '), extensions }, all];
  }
  const text = [name.replace(/_/g, ' '), schema?.title, schema?.description]
    .filter((s): s is string => typeof s === 'string')
    .join(' ')
    .toLowerCase();
  const found = FORMAT_FILTERS.filter(({ words }) => words.test(text)).map(({ filter }) => filter);
  // "jsonl" also mentions json; keep only the more specific one.
  const filters = found.some((f) => f.name === 'JSON Lines') ? found.filter((f) => f.name !== 'JSON') : found;
  return filters.length ? [...filters, all] : undefined;
}

const HOME_ROOTS = /^\/(users|home|volumes|mnt|media|tmp|private|root)(\/|$)/i;

/**
 * True when a path points at this computer: a Windows drive (`C:\...`), a
 * network share (`\\server\share`), a home or mounted-volume folder
 * (`/Users/...`, `/home/...`, `/Volumes/...`, `/mnt/...`), `~/...` or a
 * `file://` URL. False for cloud and web URLs (`s3://`, `gs://`,
 * `abfss://`, `https://`...), templated values, and paths relative to the
 * project, which travel with the code when it is deployed.
 */
export function isLocalPath(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const v = value.trim().replace(/^["']|["']$/g, '');
  if (!v) return false;
  if (/\{\{|\$\{/.test(v)) return false; // templated (env var, Jinja): can't tell
  if (/^file:\/\//i.test(v)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return false; // s3://, gs://, abfss://, https://...
  if (/^[a-z]:([\\/]|$)/i.test(v)) return true; // C:\ or C:/
  if (/^\\\\[^\\]/.test(v)) return true; // \\server\share
  if (/^~([\\/]|$)/.test(v)) return true;
  if (/^(%userprofile%|\$home)([\\/]|$)/i.test(v)) return true;
  return HOME_ROOTS.test(v.replace(/\\/g, '/'));
}
