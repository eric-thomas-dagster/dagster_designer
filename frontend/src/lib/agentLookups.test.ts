import { afterEach, describe, expect, it, vi } from 'vitest';
import { callsOf, FILES, isAgent, isOlder, libraryProblem, lookupsIn, refreshTool, RUNS, saveTool, searchTools, startLearning, toolFor, toolSettings, usesTool, withLookup, limitOf, prefixOf, withLimit } from './agentLookups';
import { normalizeServers } from '../components/AgentSidebar';

const P = 'dagster_community_components.';
const kb = (attributes: object = {}, write: object = {}) => ({
  component_type: `${P}ContextEngineeringPipelineComponent`,
  attributes: { asset_name: 'docs_kb', steps: [{ op: 'embed', model: 'm' }, { op: 'write_vector_store', provider: 'qdrant', collection_name: 'c', ...write }], ...attributes },
});
const graph = (attributes: object = {}, write: object = {}) => ({
  component_type: `${P}KnowledgeGraphBuilderComponent`,
  attributes: { asset_name: 'docs_graph', steps: [{ op: 'write_graph', graph_name: 'g', ...write }], ...attributes },
});
const tool = (settings: Record<string, any>, cls = 'KnowledgeSearchServer') => ({ component_type: `${P}${cls}Component`, attributes: settings });

afterEach(() => vi.unstubAllGlobals());

describe('what an agent can look things up in', () => {
  it('knows the agents, however their class is spelled', () => {
    for (const c of ['LiteLLMAgent', 'OpenAIAgent', 'AnthropicAgent', 'GeminiAgent']) expect(isAgent(`${P}${c}Component`)).toBe(true);
    for (const c of ['CatalogAgent', 'RagPipeline']) expect(isAgent(`${P}${c}Component`)).toBe(false);
  });

  it('searches a knowledge base the way it was built', () => {
    expect(lookupsIn([kb({ vector_store_resource_key: 'vectors', embedding_resource_key: 'ai' })])[0].settings).toEqual({
      knowledge_base: 'docs_kb', provider: 'qdrant', collection_name: 'c', vector_store_resource_key: 'vectors',
      embed_provider: 'sentence_transformers', embed_model: 'm', embedding_resource_key: 'ai',
    });
    expect(lookupsIn([kb({}, { provider: 'pgvector', api_key_env_var: 'PG' })])[0].settings).toMatchObject({ provider: 'pgvector', api_key_env_var: 'PG' });
    expect(lookupsIn([kb({ execution_mode: 'sql' }), kb({ steps: [] }), kb({}, { provider: 'weaviate' })])).toEqual([]);
  });

  it('opens a graph where it was written', () => {
    expect(lookupsIn([graph({}, { path: './g.json' })])[0].settings).toEqual({ provider: 'networkx', graph_name: 'g', path: '{{ project_root }}/g.json' });
    expect(lookupsIn([graph({ graph_resource_key: 'neo' }, { uri: 'old' })])[0].settings).toEqual({ graph_name: 'g', graph_resource_key: 'neo' });
  });

  it('says in full where a folder is, because Claude Code works in another one', () => {
    const at = (write: object, more: object = {}, others: any[] = []) => lookupsIn([kb(more, write), ...others])[0].settings;
    expect(at({ provider: undefined }).connection_string).toBe('{{ project_root }}/chroma_db');
    expect(at({ provider: 'faiss' }).connection_string).toBe('{{ project_root }}/c.faiss');
    expect(at({ provider: 'chromadb', connection_string: './data/kb' }).connection_string).toBe('{{ project_root }}/data/kb');
    for (const path of ['/data/kb', 'C:\\kb', 'https://chroma.example', '{{ env.KB }}']) expect(at({ provider: 'chromadb', connection_string: path }).connection_string).toBe(path);
    expect(at({ provider: 'qdrant' })).not.toHaveProperty('connection_string');
    const chroma = (a: object) => ({ component_type: `${P}ChromaResourceComponent`, attributes: { resource_key: 'mine', ...a } });
    expect(at({ provider: 'chromadb' }, { vector_store_resource_key: 'mine' }, [chroma({ local_path: 'store' })])).toMatchObject({ connection_string: '{{ project_root }}/store' });
    expect(at({ provider: 'chromadb' }, { vector_store_resource_key: 'mine' }, [chroma({ host: 'localhost' })])).toMatchObject({ vector_store_resource_key: 'mine' });
  });

  it('writes down what it gave, for the receipts', () => {
    const [one] = lookupsIn([kb()]);
    expect(toolSettings([], one).receipts_db_path).toBe('{{ env.DESIGNER_RECEIPTS }}');
    expect(toolSettings([{ component_type: `${P}ContextReceiptStoreComponent`, attributes: { database_path: './var/mine.sqlite3' } }], one).receipts_db_path).toBe('{{ project_root }}/var/mine.sqlite3');
    expect(toolSettings([], lookupsIn([graph()])[0])).not.toHaveProperty('receipts_db_path');
  });

  it('gives each its own tool, with a short name, and finds it again', () => {
    const long = 'a_very_long_name_for_a_knowledge_base_about_';
    const [one, two] = lookupsIn([kb({ asset_name: `${long}cats` }), kb({ asset_name: `${long}dogs` })]);
    const first = toolSettings([], one);
    const second = toolSettings([tool(first)], two);
    expect(first.mcp_server_resource_key).not.toBe(second.mcp_server_resource_key);
    for (const t of [first, second]) expect(`${t.mcp_server_resource_key}__search_knowledge`.length).toBeLessThanOrEqual(64);
    expect(first.inspection_asset_name).toBeNull();
    expect(toolFor([tool(second), tool(first)], one)).toBe(first);
    expect(toolSettings([tool(first)], one).mcp_server_resource_key).toBe(first.mcp_server_resource_key);
  });

  it('turns it on and off without touching the agent\'s other tools', () => {
    const agent = { mcp_servers: [{ name: 'github', type: 'http' }], deps: ['orders'] };
    const on = withLookup(agent, 't', true);
    expect(on).toEqual({ mcp_servers: [{ name: 'github', type: 'http' }, { server_resource_key: 't' }] });
    expect([usesTool(on, 't'), usesTool(agent, 't'), usesTool(on, undefined)]).toEqual([true, false, false]);
    expect(withLookup(on, 't', false)).toEqual({ mcp_servers: agent.mcp_servers });
    expect(withLookup(on, 't', true)).toEqual(on);
  });

  it('can look at the runs of any project, with one tool for all agents', () => {
    const settings = toolSettings([], RUNS);
    expect(settings).toEqual({ name: 'runs_lookup', resource_key: 'runs_lookup_search', mcp_server_resource_key: 'runs_lookup' });
    const mine = tool({ resource_key: 'x', mcp_server_resource_key: 'y' }, 'DagsterInstanceTools');
    expect(toolSettings([mine], RUNS)).toMatchObject({ resource_key: 'x', mcp_server_resource_key: 'y' });
  });

  it('gives the project the library’s own receipt store along with its first search tool, and only then', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: any) => { calls.push([url.split('/').slice(-2).join('/'), JSON.parse(init.body)]); return { ok: true, status: 200, json: async () => ({ assets_regenerated: true }) }; });
    const [lookup] = lookupsIn([kb()]);
    await saveTool('p', [kb()], lookup);
    expect(calls.map(([u]) => u)).toEqual(['install/context_receipt_store', 'configure/context_receipt_store', 'install/knowledge_search_server', 'configure/knowledge_search_server'].map((u) => expect.stringContaining(u.split('/')[1])));
    const at = calls[1][1].config.database_path;
    expect(calls[1][1]).toMatchObject({ refresh: false, config: { resource_key: 'context_receipts', usage_sensor_enabled: true } });
    expect(calls[3][1].config.receipts_db_path).toBe(`{{ project_root }}/${at.replace(/^\.\//, '')}`);
    calls.length = 0;
    await saveTool('p', [kb(), { ...tool({ resource_key: 'mine', database_path: './r.sqlite3' }), component_type: 'dagster_community_components.ContextReceiptStoreComponent' }], lookup);
    expect(calls.map(([u]) => u).some((u) => u.includes('receipt_store'))).toBe(false);
  });

  it('has a knowledge base learn from ratings, with the store it needs, and keeps what somebody set', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (_: string, init: any) => { calls.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ assets_regenerated: true }) }; });
    await startLearning('p', [{ id: 'docs', ...kb() }, { id: 'context_receipts', component_type: `${P}CsvComponent` }], 'docs_kb');
    expect(calls[1].config).toMatchObject({ name: 'context_receipts_2', resource_key: 'context_receipts_2' });
    expect(calls[2].config).toMatchObject({ name: 'docs', asset_name: 'docs_kb', receipts: { resource_key: 'context_receipts_2', window_days: 30, quarantine: { mode: 'flag' } } });
    calls.length = 0;
    await startLearning('p', [{ id: 'docs', ...kb({ receipts: { resource_key: 'mine', window_days: 7 } }) }, { component_type: `${P}ContextReceiptStoreComponent`, attributes: { resource_key: 'mine' } }], 'docs_kb');
    expect(calls).toHaveLength(1);
    expect(calls[0].config.receipts).toEqual({ resource_key: 'mine', window_days: 7, quarantine: { mean_outcome_below: -0.3, mode: 'flag' } });
  });

  it('follows a knowledge base that was moved, and leaves one that was not alone', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', async (url: string, init: any) => { calls.push([url, JSON.parse(init.body)]); return { ok: true, status: 200, json: async () => ({ assets_regenerated: true }) }; });
    const [before] = lookupsIn([kb()]);
    const search = tool({ ...toolSettings([], before), receipts_db_path: '/mine.sqlite3' });
    await refreshTool('p', [kb(), search], 'docs_kb');
    await refreshTool('p', [kb()], 'docs_kb');
    expect(calls).toEqual([]);
    await refreshTool('p', [kb({}, { collection_name: 'moved' }), search], 'docs_kb');
    expect(calls).toHaveLength(1);
    expect(calls[0][1].config).toMatchObject({ collection_name: 'moved', mcp_server_resource_key: 'docs_kb_lookup' });
  });

  it('asks for a newer library only when the project needs one', async () => {
    expect([isOlder('0.10.289', '0.10.290'), isOlder('0.10.290', '0.10.290'), isOlder('0.11', '0.10.290'), isOlder('0.9.400', '0.10.290')]).toEqual([true, false, false, true]);
    const library = (installed: string, latest: string) => vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ installed, latest }) }));
    library('0.10.291', '0.10.291');
    expect(await libraryProblem('p')).toBeNull();
    library('0.10.200', '0.10.300');
    expect((await libraryProblem('p'))?.canUpdate).toBe(true);
    library('0.10.290', '0.10.290');
    expect(await libraryProblem('p')).toMatchObject({ canUpdate: false, message: expect.stringContaining("isn't out yet") });
  });

  it('reads tool servers saved by the old form as what they meant', () => {
    expect(normalizeServers([{ name: 'g', url: 'u', transport: 'http', auth_env_var: 'T' }, { url: 'https://x' }, { server_resource_key: 't' }])).toEqual([
      { name: 'g', url: 'u', type: 'http', headers: { Authorization: 'Bearer ${T}' } }, { url: 'https://x', type: 'http' }, { server_resource_key: 't' }]);
  });
});

describe('charts and files', () => {
  it('has one maker in a project, and keeps where it puts them', () => {
    const first = toolSettings([], FILES);
    expect(first).toMatchObject({ name: 'charts_and_files', mcp_server_resource_key: 'charts_and_files', resource_key: 'charts_and_files_maker', files_dir: '~/.dagster_agent_files' });
    const mine = { component_type: `${P}ReportToolsServerComponent`, attributes: { mcp_server_resource_key: 'reports', files_dir: '/data', max_files_per_run: 3 } };
    expect(toolSettings([mine], FILES)).toMatchObject({ mcp_server_resource_key: 'reports', files_dir: '/data', max_files_per_run: 3 });
    expect(callsOf([mine], { mcp_servers: [{ server_resource_key: 'reports' }] })).toEqual(['Charts and files']);
  });
});

describe('what a step may call', () => {
  it('names each thing once, its specialists\' too, the way the screen does', () => {
    const components = [kb()];
    const docs = toolSettings(components, lookupsIn(components)[0]).mcp_server_resource_key;
    const runs = toolSettings(components, RUNS).mcp_server_resource_key;
    const step = { mcp_servers: [{ server_resource_key: docs }, { server_resource_key: 'github' }], specialists: [{ mcp_servers: [{ server_resource_key: runs }, { server_resource_key: docs }] }] };
    expect(callsOf(components, step)).toEqual(['docs_kb', 'github', "This project's runs"]);
    expect(callsOf(components, {})).toEqual([]);
  });
});

describe('which tools an agent may use', () => {
  const wiki = { component_type: 'dagster_community_components.MCPServerResourceComponent', attributes: { resource_key: 'wiki', name: 'company wiki' } };
  const agent = { mcp_servers: [{ server_resource_key: 'wiki' }, { server_resource_key: 'docs_lookup' }, { name: 'files' }] };

  it('knows the name a server puts in front of its tools', () => {
    expect(agent.mcp_servers.map((s) => prefixOf([wiki], s))).toEqual(['company wiki', 'docs_lookup', 'files']);
  });

  it('keeps the other servers usable when one is limited, and drops the list when none is', () => {
    const limited: Record<string, any> = { ...agent, ...withLimit([wiki], agent, 'company wiki', ['read']) };
    expect(limited.allowed_tools).toEqual(['docs_lookup__*', 'files__*', 'company wiki__read']);
    expect(limitOf(limited, 'company wiki')).toEqual(['read']);
    expect(limitOf(limited, 'files')).toBeNull();
    expect(withLimit([wiki], limited, 'company wiki', null)).toEqual({ allowed_tools: null });
  });

  it('lets a server that is ticked later in, and forgets one that is unticked', () => {
    const limited: Record<string, any> = { ...agent, ...withLimit([wiki], agent, 'company wiki', ['read']) };
    expect(withLookup(limited, 'github', true).allowed_tools).toContain('github__*');
    expect(withLookup(limited, 'wiki', false, 'company wiki').allowed_tools).toBeNull();
    expect(withLookup(agent, 'github', true)).not.toHaveProperty('allowed_tools');
  });
});

it('knows its own search tools, which never change anything', () => {
  const at = (id: string, attributes: Record<string, any>) => ({ component_type: `dagster_community_components.${id}`, attributes }) as any;
  expect(searchTools([at('KnowledgeSearchServerComponent', { mcp_server_resource_key: 'docs_lookup' }), at('McpServerResourceComponent', { resource_key: 'crm' })])).toEqual(['docs_lookup']);
});
