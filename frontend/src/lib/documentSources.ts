/**
 * Places a knowledge base or graph can read text from. Each is a library step that returns one row per document with the same
 * columns, so whoever builds on it doesn't have to pick any. Adding a source here is all it takes to offer it in both forms.
 */
import { extractComponentId } from './componentId';

export interface SourceField {
  key: string;
  label: string;
  placeholder?: string;
  help?: string;
  optional?: boolean;
  initial?: string;
  options?: { value: string; label: string }[];
  /** Offers the project's connections of these classes. */
  connection?: string[];
  /** Hidden once a connection is picked, which carries the login. */
  login?: boolean;
}

type Values = Record<string, string>;

export interface DocumentSource {
  id: string;
  label: string;
  hint: string;
  componentId: string;
  fields: SourceField[];
  /** The step's settings, without its name. */
  build: (v: Values) => Record<string, unknown>;
  /** What to call it, before it's made safe and unique. */
  nameFrom: (v: Values) => string;
  /** False when the columns depend on the data. */
  documentColumns: boolean;
}

export const DOCUMENT_COLUMNS = ['doc_id', 'content', 'title', 'url'];
/** Kept with each passage, so an answer can link to its page. */
export const DOCUMENT_METADATA = ['title', 'url'];

/** Sources and what's built on them sit together on the canvas. */
export const KNOWLEDGE_GROUP = 'knowledge';

const withScheme = (url: string) => (/^https?:\/\//i.test(url) ? url : `https://${url}`);
const host = (url: string) => {
  try { return new URL(withScheme(url)).hostname.replace(/^www\./, ''); } catch { return 'website'; }
};
const lastPart = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';

/** "dagster-io/dagster", or any github.com address inside the repository. */
export function parseRepo(text: string): { owner: string; repo: string } | null {
  const m = text.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '').match(/^([\w.-]+)\/([\w.-]+?)(\.git)?(\/.*)?$/);
  return m ? { owner: m[1], repo: m[2] } : null;
}

export const DOCUMENT_SOURCES: DocumentSource[] = [
  {
    id: 'website', label: 'A website', hint: 'Reads its pages. Free, no account', componentId: 'sitemap_crawler_ingestion', documentColumns: true,
    fields: [
      { key: 'url', label: 'Address', placeholder: 'https://docs.example.com', help: 'Follows the links on this page. An address ending in .xml is read as a sitemap: every page it lists.' },
      { key: 'include', label: 'Only addresses containing', placeholder: '/docs/', optional: true },
      { key: 'maxPages', label: 'Most pages to read', initial: '100', help: 'Not used with a sitemap.' },
    ],
    build: (v) => ({
      ...(/\.xml(\?.*)?$/i.test(v.url) ? { sitemap_url: withScheme(v.url) } : { start_urls: withScheme(v.url), max_pages: Number(v.maxPages) || 100 }),
      ...(v.include ? { include_patterns: v.include } : {}),
      strip_boilerplate: true,
    }),
    nameFrom: (v) => `${host(v.url)}_pages`,
  },
  {
    id: 'github', label: 'GitHub', hint: 'Docs, issues and pull requests from a repository', componentId: 'github_documents', documentColumns: true,
    fields: [
      { key: 'repo', label: 'Repository', placeholder: 'owner/name', help: 'Or paste its address.' },
      { key: 'what', label: 'What to read', initial: 'files', options: [
        { value: 'files', label: 'Documentation files' }, { value: 'issues,prs', label: 'Issues and pull requests' }, { value: 'files,issues,prs', label: 'Everything' },
      ] },
      { key: 'prefix', label: 'Only this folder', placeholder: 'docs/', optional: true },
      { key: 'connection', label: 'GitHub connection', connection: ['GithubResource', 'GitHubResource'], optional: true },
      { key: 'token', label: 'Access token variable', placeholder: 'GITHUB_TOKEN', optional: true, login: true, help: 'Only needed for private repositories, or to read a lot.' },
    ],
    build: (v) => ({
      ...parseRepo(v.repo), resources: v.what,
      // One download, instead of a request per file: without a token GitHub allows 60 an hour.
      ...(v.what.includes('files') ? { files_source: 'archive', file_extensions: '.md,.mdx,.txt,.rst' } : {}),
      ...(v.prefix ? { path_prefix: v.prefix } : {}),
      ...(v.connection ? { resource_key: v.connection } : v.token ? { access_token_env_var: v.token } : {}),
    }),
    nameFrom: (v) => `${parseRepo(v.repo)?.repo ?? 'github'}_docs`,
  },
  {
    id: 'folder', label: 'A folder of files', hint: 'PDF, Word, Markdown, text or web pages', componentId: 'document_corpus', documentColumns: true,
    fields: [
      { key: 'path', label: 'Folder', placeholder: 'C:\\Users\\me\\Documents\\handbook', help: 'The full path. Folders inside it are read too.' },
      { key: 'glob', label: 'Kind of file', initial: '**/*.pdf', options: [
        { value: '**/*.pdf', label: 'PDF' }, { value: '**/*.docx', label: 'Word' }, { value: '**/*.md', label: 'Markdown' },
        { value: '**/*.txt', label: 'Text' }, { value: '**/*.html', label: 'Web pages' }, { value: '**/*.pptx', label: 'PowerPoint' },
      ] },
    ],
    build: (v) => ({ source_dir: v.path, file_glob: v.glob }),
    nameFrom: (v) => `${lastPart(v.path)}_files`,
  },
  {
    id: 'notion', label: 'Notion', hint: 'Every page shared with your integration', componentId: 'notion_documents', documentColumns: true,
    fields: [
      { key: 'connection', label: 'Notion connection', connection: ['NotionResource'], optional: true },
      { key: 'token', label: 'Integration token variable', initial: 'NOTION_API_KEY', login: true },
      { key: 'database', label: 'Only this database', placeholder: 'Database ID', optional: true },
    ],
    build: (v) => ({
      ...(v.database ? { database_id: v.database } : { search_shared: true }),
      ...(v.connection ? { resource_key: v.connection } : { api_key_env_var: v.token }),
    }),
    nameFrom: () => 'notion_pages',
  },
  {
    id: 'confluence', label: 'Confluence', hint: 'Every page in a space', componentId: 'confluence_documents', documentColumns: true,
    fields: [
      { key: 'site', label: 'Site address', placeholder: 'https://yoursite.atlassian.net' },
      { key: 'space', label: 'Space key', placeholder: 'ENG' },
      { key: 'connection', label: 'Confluence connection', connection: ['ConfluenceResource'], optional: true },
      { key: 'email', label: 'Email variable', initial: 'CONFLUENCE_EMAIL', login: true },
      { key: 'token', label: 'API token variable', initial: 'CONFLUENCE_API_TOKEN', login: true },
    ],
    build: (v) => ({
      base_url: withScheme(v.site).replace(/^(https?:\/\/[^/]+).*$/i, '$1'), space_key: v.space,
      ...(v.connection ? { resource_key: v.connection } : { email_env_var: v.email, api_token_env_var: v.token }),
    }),
    nameFrom: (v) => `${v.space}_pages`,
  },
  {
    id: 'google_drive', label: 'Google Drive', hint: 'Docs, Sheets, Slides and PDFs in a folder', componentId: 'google_drive_documents', documentColumns: true,
    fields: [
      { key: 'folder', label: 'Folder', placeholder: 'Folder address or ID', help: 'Share the folder with your service account first.' },
      { key: 'key', label: 'Service account key file', placeholder: 'C:\\keys\\google.json' },
    ],
    build: (v) => ({ drive_folder_id: v.folder.match(/folders\/([\w-]+)/)?.[1] ?? v.folder, credentials_path: v.key, recursive: true }),
    nameFrom: () => 'drive_files',
  },
  {
    id: 'csv', label: 'A spreadsheet (CSV)', hint: 'Each row becomes one searchable item', componentId: 'dataframe_from_csv', documentColumns: false,
    fields: [{ key: 'path', label: 'File path or web address', placeholder: 'C:\\Users\\me\\tickets.csv' }],
    build: (v) => ({ file_path: v.path }),
    nameFrom: (v) => lastPart(v.path.split('?')[0]).replace(/\.[^.]+$/, ''),
  },
];

/** The fields to show: a login's own fields go away once a connection carries it. */
export const visibleFields = (s: DocumentSource, v: Values) => s.fields.filter((f) => !(f.login && v.connection));

export const initialValues = (s: DocumentSource): Values => Object.fromEntries(s.fields.map((f) => [f.key, f.initial ?? '']));

/** What's stopping it from being added, or null. */
export function sourceProblem(s: DocumentSource, v: Values): string | null {
  const missing = visibleFields(s, v).find((f) => !f.optional && !v[f.key]?.trim());
  if (missing) return `Fill in “${missing.label}”.`;
  return s.id === 'github' && !parseRepo(v.repo) ? 'The repository looks like owner/name.' : null;
}

/** A new step's settings, with a name nothing in the project uses. */
export function buildSource(s: DocumentSource, values: Values, taken: Set<string>): Record<string, unknown> & { asset_name: string } {
  const v = Object.fromEntries(Object.entries(values).map(([k, x]) => [k, x.trim()]));
  let base = s.nameFrom(v).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'documents';
  if (!/^[a-z]/.test(base)) base = `source_${base}`;
  const name = freeName(base, taken);
  return { name, asset_name: name, group_name: KNOWLEDGE_GROUP, ...s.build(v) };
}

const BUILDS_FROM_TEXT = ['context_engineering_pipeline', 'knowledge_graph_builder', 'rag_pipeline'];

/** A knowledge base, a graph, or answers: what it returns is passages and links, not text to start from. */
export const buildsFromText = (componentType?: string | null) => !!componentType && BUILDS_FROM_TEXT.includes(extractComponentId(componentType));

/** Every name a new step can't have: it would replace the step that has it. */
export function takenNames(project: { components: any[]; graph: { nodes: any[] } }): Set<string> {
  return new Set([
    ...project.components.flatMap((c) => [String(c.id), String(c.attributes?.asset_name ?? '')]),
    ...project.graph.nodes.map((n) => String(n.data?.asset_key || n.id)),
  ]);
}

/** The name, or the first of name_2, name_3 … that is free. */
export function freeName(name: string, taken: Set<string>): string {
  let free = name;
  for (let i = 2; taken.has(free); i++) free = `${name}_${i}`;
  return free;
}

/** The columns a step is known to return before it has ever run. */
export function knownColumns(componentType?: string | null): string[] {
  const id = componentType ? extractComponentId(componentType) : '';
  return DOCUMENT_SOURCES.some((s) => s.documentColumns && s.componentId === id) ? DOCUMENT_COLUMNS : [];
}
