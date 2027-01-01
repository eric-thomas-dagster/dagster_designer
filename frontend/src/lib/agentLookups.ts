/**
 * What an agent can look things up in: the project's knowledge bases and graphs. Each gets a small search tool of its own
 * (knowledge_search_server / knowledge_graph_search_server), which any agent uses by name.
 */
import { API_BASE } from '../services/api';
import { addStep } from './addStep';
import { extractComponentId } from './componentId';
import type { LibraryVersionStatus } from './libraryVersion';

type Attributes = Record<string, any>;
interface Step { id?: string; component_type: string; attributes?: Attributes }

const AGENTS = ['anthropic_agent', 'gemini_agent', 'litellm_agent', 'openai_agent', 'snowflake_cortex_agent', 'vercel_ai_gateway_agent'];
export const isAgent = (componentType?: string | null) => !!componentType && AGENTS.includes(extractComponentId(componentType));

export interface Lookup {
  kind: 'knowledge' | 'graph' | 'runs' | 'files';
  /** The step it looks in; for `runs` and `files`, what it's called on screen. */
  assetName: string;
  /** The search tool's component, and its settings. */
  tool: string;
  settings: Attributes;
}

// The tools can only search what they know how to open and embed for.
const STORES = ['chromadb', 'qdrant', 'pinecone', 'pgvector', 'faiss', 'lancedb'];
const EMBEDDINGS = ['sentence_transformers', 'openai', 'cohere', 'litellm', 'voyage'];
const GRAPHS = ['networkx', 'postgres', 'neo4j', 'falkordb', 'memgraph', 'arcadedb'];

/** Only the settings that are filled in. */
const filled = (settings: Attributes) => Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined && v !== null && v !== ''));

/** Where a store that is a folder on this computer is, from the project's own folder: an agent such as Claude Code works in another
 *  one, and would look for it there. Undefined for a store that is somewhere else. */
const LOCAL: Record<string, (name: string) => string> = { chromadb: () => 'chroma_db', faiss: (name) => `${name}.faiss`, lancedb: () => 'lancedb_data' };
const inProject = (path: string) => (/^([\\/~]|[A-Za-z]:|\{\{|[a-z0-9]+:\/\/)/i.test(path) ? path : `{{ project_root }}/${path.replace(/^\.[\\/]/, '')}`);
/** The folder of a saved Chroma connection that has no server. */
const chromaFolder = (components: Step[], key?: string) => {
  const c = components.find((x) => extractComponentId(x.component_type) === 'chroma_resource' && (x.attributes?.resource_key ?? 'chroma_resource') === key)?.attributes;
  return c && !c.host ? c.local_path || 'chroma_db' : undefined;
};

function knowledge(a: Attributes, components: Step[]): Lookup | null {
  const steps: Attributes[] = Array.isArray(a.steps) ? a.steps : [];
  const write = steps.find((s) => s?.op === 'write_vector_store');
  const embed = steps.find((s) => s?.op === 'embed') ?? {};
  if (!a.asset_name || !write || a.execution_mode === 'sql') return null;
  const provider = write.provider || 'chromadb';
  const embedProvider = embed.provider || 'sentence_transformers';
  if (!STORES.includes(provider) || !EMBEDDINGS.includes(embedProvider)) return null;
  const folder = provider === 'chromadb' ? chromaFolder(components, a.vector_store_resource_key) : undefined;
  const connection = folder ? undefined : a.vector_store_resource_key;
  const collection = write.collection_name || `${a.asset_name}_kb`;
  const at = folder ?? write.connection_string ?? LOCAL[provider]?.(collection);
  return {
    kind: 'knowledge', assetName: a.asset_name, tool: 'knowledge_search_server',
    settings: filled({
      knowledge_base: a.asset_name, provider, collection_name: collection,
      ...(connection ? { vector_store_resource_key: connection } : { connection_string: at && LOCAL[provider] ? inProject(at) : at, api_key_env_var: write.api_key_env_var }),
      embed_provider: embedProvider, embed_model: embed.model, embed_api_key_env_var: embed.api_key_env_var, embedding_resource_key: a.embedding_resource_key,
    }),
  };
}

function graph(a: Attributes): Lookup | null {
  const write = (Array.isArray(a.steps) ? a.steps : []).find((s: Attributes) => s?.op === 'write_graph');
  if (!a.asset_name || !write || a.execution_mode === 'sql') return null;
  const connection = a.graph_resource_key;
  const provider = write.provider || (connection ? undefined : 'networkx');
  if (provider && !GRAPHS.includes(provider)) return null;
  const login = Object.fromEntries(['path', 'uri', 'username_env_var', 'password_env_var', 'host', 'port', 'url_env_var'].map((k) => [k, write[k]]));
  return {
    kind: 'graph', assetName: a.asset_name, tool: 'knowledge_graph_search_server',
    settings: filled({
      provider, graph_name: write.graph_name || 'knowledge_graph', database: write.database, table_prefix: write.table_prefix,
      ...(connection ? { graph_resource_key: connection } : provider === 'networkx' ? { ...login, path: inProject(write.path || `${write.graph_name || 'knowledge_graph'}.json`) } : login),
    }),
  };
}

/** What ran, what failed and why. Every project has it. */
export const RUNS: Lookup = { kind: 'runs', assetName: "This project's runs", tool: 'dagster_instance_tools', settings: {} };
/** It also loads the project, to know what depends on what, and gets longer answers than usual: a list cut short makes for a wrong one. One Designer didn't make may keep its definitions somewhere else. */
export const runsOf = (project?: { root_module?: string | null; is_imported?: boolean } | null): Lookup =>
  (project?.root_module && !project.is_imported ? { ...RUNS, settings: { definitions_module: `${project.root_module}.definitions`, max_result_chars: 24000 } } : RUNS);

/** Charts, PDFs, Word, Excel and PowerPoint files. It makes them from what the agent found and changes nothing else; whatever posts the
 *  answer in Slack or Teams posts them too (`filesDirOf`). In the home folder, because a chart can hold numbers that aren't for everybody. */
export const FILES: Lookup = { kind: 'files', assetName: 'Charts and files', tool: 'report_tools_server', settings: { files_dir: '~/.dagster_agent_files' } };
/** The first library whose agents keep the files of each run apart, so the right ones are posted. */
export const FILES_LIBRARY = '0.10.334';
/** The folder of the files these tools make, when there is one among them. */
export const filesDirOf = (components: Step[], tools: string[]): string | undefined =>
  components.find((c) => extractComponentId(c.component_type) === FILES.tool && tools.includes(c.attributes?.mcp_server_resource_key))?.attributes?.files_dir;

export function lookupsIn(components: Step[]): Lookup[] {
  return components.flatMap((c) => {
    const id = extractComponentId(c.component_type);
    const found = id === 'context_engineering_pipeline' ? knowledge(c.attributes ?? {}, components) : id === 'knowledge_graph_builder' ? graph(c.attributes ?? {}) : null;
    return found ? [found] : [];
  });
}

/** The name agents use for a lookup's tool. Short, because it goes in front of every tool name and models allow 64 characters. */
const LONGEST = 36;
const suffix = '_lookup';

/** The project's own search tools: whatever an agent does with them, nothing changes. */
export const searchTools = (components: Step[]): string[] =>
  components.flatMap((c) => (['knowledge_search_server', 'knowledge_graph_search_server'].includes(extractComponentId(c.component_type)) && c.attributes?.mcp_server_resource_key ? [c.attributes.mcp_server_resource_key] : []));

/** A project has one of these, whatever it was made for. */
const EVERYWHERE = ['runs', 'files'];
/** The tool the project already has for it. The step it belongs to is kept in its description. */
const madeFor = (lookup: Lookup) => `Lets agents look things up in ${lookup.assetName}.`;
export const toolFor = (components: Step[], lookup: Lookup): Attributes | undefined =>
  components.find((c) => extractComponentId(c.component_type) === lookup.tool && c.attributes?.mcp_server_resource_key && (EVERYWHERE.includes(lookup.kind) || c.attributes.description === madeFor(lookup)))?.attributes;

/** The project's own receipt store, a part of the component library: its sensor says on each asset how it is used and rated, in Dagster too. */
const STORE = { resource_key: 'context_receipts', database_path: './.designer_dagster_home/context-receipts.sqlite3', usage_sensor_enabled: true };
const NO_STORE = '{{ env.DESIGNER_RECEIPTS }}';
/** Where a search tool writes down which passages it gave, for the receipts. The way it is named in `env` is of projects from before they had a store. */
const receiptsAt = (components: Step[]) => {
  const store = components.find((c) => extractComponentId(c.component_type) === 'context_receipt_store')?.attributes;
  return store?.database_path && (store.backend ?? 'sqlite') === 'sqlite' ? inProject(store.database_path) : NO_STORE;
};

export function toolSettings(components: Step[], lookup: Lookup): Attributes & { mcp_server_resource_key: string } {
  const had = toolFor(components, lookup);
  let name = had?.mcp_server_resource_key as string | undefined;
  if (!name && lookup.kind === 'files') {
    const taken = new Set(components.flatMap((c) => [c.id, c.attributes?.resource_key, c.attributes?.mcp_server_resource_key]));
    name = 'charts_and_files';
    for (let i = 2; taken.has(name); i++) name = `charts_and_files_${i}`;
  }
  if (!name) {
    const taken = new Set(components.flatMap((c) => [c.attributes?.resource_key, c.attributes?.mcp_server_resource_key]));
    const base = (lookup.kind === 'runs' ? 'runs' : lookup.assetName).replace(/[^A-Za-z0-9_]/g, '_').slice(0, LONGEST - suffix.length);
    name = `${base}${suffix}`;
    for (let i = 2; taken.has(name); i++) name = `${base}_${i}${suffix}`;
  }
  // What it makes looks like the rest of what the project sends.
  const brand = components.find((c) => extractComponentId(c.component_type) === 'branding_resource');
  if (lookup.kind === 'files') return { ...lookup.settings, ...(brand && { branding_key: brand.attributes?.resource_key ?? 'branding' }), ...had, name, resource_key: had?.resource_key ?? `${name}_maker`, mcp_server_resource_key: name };
  if (lookup.kind === 'runs') return { ...lookup.settings, name, resource_key: had?.resource_key ?? `${name}_search`, mcp_server_resource_key: name };
  return {
    name, resource_key: `${name}_search`, mcp_server_resource_key: name, ...lookup.settings,
    // The tool shows up as part of the agents that use it, not as a step of its own.
    inspection_asset_name: null, description: madeFor(lookup),
    ...(lookup.kind === 'knowledge' ? { receipts_db_path: had?.receipts_db_path || receiptsAt(components) } : {}),
    ...(lookup.kind === 'knowledge' && had?.rerank_model ? { rerank_model: had.rerank_model, ...(had.rerank_api_key_env_var ? { rerank_api_key_env_var: had.rerank_api_key_env_var } : {}) } : {}),
  };
}

const servers = (agent: Attributes): Attributes[] => (Array.isArray(agent.mcp_servers) ? agent.mcp_servers : []);
/** What a step may call while it works, by the names people know. It isn't fed by them, so the lineage graph doesn't show them. */
export function callsOf(components: Step[], step: Attributes): string[] {
  const made = new Map([...lookupsIn(components), RUNS, FILES].map((l) => [toolSettings(components, l).mcp_server_resource_key, l.assetName]));
  const all = [...[step, step.executor ?? {}, ...(Array.isArray(step.specialists) ? step.specialists : [])].flatMap(servers), ...(step.server ? [step.server] : [])];
  return [...new Set(all.map((s) => made.get(s?.server_resource_key) ?? s?.server_resource_key ?? s?.name ?? s?.command ?? s?.url).filter(Boolean).map(String))];
}

export const usesTool = (agent: Attributes, tool?: string) => !!tool && servers(agent).some((s) => s?.server_resource_key === tool);

/** The agent's settings that change when it may, or may no longer, look things up somewhere. It only refers to that place:
 *  it isn't fed by it, so there's no line on the canvas. */
export function withLookup(agent: Attributes, tool: string, on: boolean, prefix = tool): Attributes {
  const others = servers(agent).filter((s) => s?.server_resource_key !== tool);
  // Where only some tools are allowed, a server that isn't on that list could do nothing.
  const allowed = allowList(agent).filter((p) => !p.startsWith(`${prefix}__`));
  return {
    mcp_servers: on ? [...others, { server_resource_key: tool }] : others,
    ...(allowList(agent).length ? { allowed_tools: tidy(on ? [...allowed, `${prefix}__*`] : allowed) } : {}),
  };
}

const allowList = (agent: Attributes): string[] => (Array.isArray(agent.allowed_tools) ? agent.allowed_tools : []);
/** No list at all means every tool. */
const tidy = (allowed: string[]) => (allowed.every((p) => /^[^*]+__\*$/.test(p)) ? null : allowed);

/** What goes in front of a server's tools in an agent's list of allowed ones: the server's own name. */
export function prefixOf(components: Step[], server: Attributes): string {
  const key = server.server_resource_key;
  if (!key) return server.name ?? '';
  const general = components.find((c) => extractComponentId(c.component_type) === 'mcp_server_resource' && c.attributes?.resource_key === key);
  return general?.attributes?.name || key;
}

/** The only tools of this server the agent may use, or null when it may use them all. */
export function limitOf(agent: Attributes, prefix: string): string[] | null {
  const own = allowList(agent).filter((p) => p.startsWith(`${prefix}__`)).map((p) => p.slice(prefix.length + 2));
  return allowList(agent).length === 0 || own.includes('*') ? null : own;
}

export function withLimit(components: Step[], agent: Attributes, prefix: string, tools: string[] | null): Attributes {
  const before = allowList(agent).length ? allowList(agent) : servers(agent).map((s) => `${prefixOf(components, s)}__*`);
  const others = before.filter((p) => !p.startsWith(`${prefix}__`));
  return { allowed_tools: tidy([...others, ...(tools ?? ['*']).map((t) => `${prefix}__${t}`)]) };
}

/** The first version of the library whose search tools take a saved connection. */
export const NEEDS_LIBRARY = '0.10.291';

export function isOlder(version: string, than: string): boolean {
  const [a, b] = [version, than].map((v) => v.split('.').map((n) => parseInt(n, 10) || 0));
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  return false;
}

/** Null when the project's library is new enough. */
export async function libraryProblem(projectId: string, needs = NEEDS_LIBRARY): Promise<{ message: string; canUpdate: boolean } | null> {
  const status: LibraryVersionStatus | null = await fetch(`${API_BASE}/templates/library-version/${projectId}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!status?.installed || !isOlder(status.installed, needs)) return null;
  return status.latest && !isOlder(status.latest, needs)
    ? { message: `This project has version ${status.installed} of Eric's component library, and this needs ${needs}.`, canUpdate: true }
    : { message: `This needs version ${needs} of Eric's component library, which isn't out yet.`, canUpdate: false };
}

const receiptStoreOf = (components: Step[]) => components.find((c) => extractComponentId(c.component_type) === 'context_receipt_store');

/** The name of the project's receipt store, which it gets when it has none. It is only written: the step saved after it loads the project. */
export async function receiptStore(projectId: string, components: Step[]): Promise<string> {
  const has = receiptStoreOf(components);
  if (has) return has.attributes?.resource_key || STORE.resource_key;
  const taken = new Set(components.flatMap((c) => [c.id, c.attributes?.resource_key]));
  let name = STORE.resource_key;
  for (let i = 2; taken.has(name); i++) name = `${STORE.resource_key}_${i}`;
  await addStep(projectId, 'context_receipt_store', { name, ...STORE, resource_key: name }, false, { refresh: false });
  return name;
}

/** Has the project's receipt store say on each agent how it is rated. That is a trigger of its own, which starts no runs. */
export async function usageOn(projectId: string, components: Step[]): Promise<void> {
  const has = receiptStoreOf(components), on = { usage_sensor_enabled: true, usage_sensor_default_status: 'running' };
  if (!has) await addStep(projectId, 'context_receipt_store', { name: STORE.resource_key, ...STORE, ...on }, false, { refresh: false });
  else if (Object.entries(on).some(([k, v]) => has.attributes?.[k] !== v)) await addStep(projectId, 'context_receipt_store', { ...has.attributes, ...on, name: has.id }, true, { refresh: false });
}

/** How a knowledge base learns: each time it is built it reads the ratings, and searches leave out what keeps being rated badly.
 *  Nothing is deleted, so a passage comes back when its ratings get better or old. */
export const LEARN = { window_days: 30, quarantine: { mean_outcome_below: -0.3, mode: 'flag' } };
const baseOf = (components: Step[], assetName: string) => components.find((c) => extractComponentId(c.component_type) === 'context_engineering_pipeline' && c.attributes?.asset_name === assetName);
export const learns = (components: Step[], assetName: string) => !!baseOf(components, assetName)?.attributes?.receipts?.quarantine;

/** Has a knowledge base learn from the ratings of the answers it was used for. */
export async function startLearning(projectId: string, components: Step[], assetName: string): Promise<void> {
  const base = baseOf(components, assetName);
  if (!base?.id) return;
  const receipts = { ...LEARN, resource_key: await receiptStore(projectId, components), ...base.attributes?.receipts };
  const saved = await addStep(projectId, 'context_engineering_pipeline', { ...base.attributes, name: base.id, receipts: { ...receipts, quarantine: receipts.quarantine || LEARN.quarantine } }, true);
  if (!saved.assets_regenerated) throw new Error(saved.regenerate_error || "Dagster couldn't load it.");
}

/** An AI that reads the closest passages and puts the most useful first; null for the order the search gives. */
export type Reranker = { model: string; key: string } | null;
/** The first library whose search can ask the newest Claude and GPT models for it. */
export const RERANK_LIBRARY = '0.10.339';
export const rerankerOf = (components: Step[], lookup: Lookup): Reranker => {
  const had = toolFor(components, lookup);
  return had?.rerank_model ? { model: had.rerank_model, key: had.rerank_api_key_env_var ?? 'COHERE_API_KEY' } : null;
};

/** Sets up the search tool, or brings it up to date, and returns the name agents use for it. */
export async function saveTool(projectId: string, components: Step[], lookup: Lookup, reranker: Reranker = rerankerOf(components, lookup)): Promise<string> {
  const { rerank_model: _m, rerank_api_key_env_var: _k, ...rest } = toolSettings(components, lookup);
  const settings: Attributes & { mcp_server_resource_key: string } = { ...rest, mcp_server_resource_key: rest.mcp_server_resource_key, ...(reranker ? { rerank_model: reranker.model, rerank_api_key_env_var: reranker.key } : {}) };
  if (lookup.kind === 'knowledge' && !receiptStoreOf(components) && settings.receipts_db_path === NO_STORE) {
    await receiptStore(projectId, components);
    settings.receipts_db_path = inProject(STORE.database_path);
  }
  const saved = await addStep(projectId, lookup.tool, settings, !!toolFor(components, lookup));
  if (!saved.assets_regenerated) throw new Error(saved.regenerate_error || "Dagster couldn't load it.");
  if (saved.dependency_warning) throw new Error(saved.dependency_warning);
  return settings.mcp_server_resource_key;
}

/** Whether its search tool is there but set up the old way, so that what gets used isn't written down, or an agent looks in the wrong folder. */
export function outdated(components: Step[], lookup: Lookup): boolean {
  const had = toolFor(components, lookup);
  return !!had && Object.entries(toolSettings(components, lookup)).some(([k, v]) => !['name', 'inspection_asset_name'].includes(k) && v !== null && had[k] !== v);
}

/** After a knowledge base was changed: its search tool has to look in the same place, the same way. */
export async function refreshTool(projectId: string, components: Step[], assetName: string): Promise<void> {
  const lookup = lookupsIn(components).find((l) => l.assetName === assetName);
  const had = lookup && toolFor(components, lookup);
  if (!lookup || !had) return;
  const now = toolSettings(components, lookup);
  if (Object.entries(now).some(([k, v]) => k !== 'name' && v !== null && had[k] !== v)) await saveTool(projectId, components, lookup);
}
