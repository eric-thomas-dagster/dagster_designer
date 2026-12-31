// @vitest-environment jsdom
import { useState, type ComponentType } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { assetsApi, connectionsApi } from '@/services/api';

const saveGuided = vi.fn(async (..._a: any[]) => {});
vi.mock('@/lib/addStep', async (real) => ({ ...(await real<object>()), saveGuided: (...a: any[]) => saveGuided(...a) }));
vi.mock('@monaco-editor/react', () => ({ default: () => null }));
vi.mock('./KeyFromPlus', () => ({ usePlusKeys: () => [], KeyFromPlus: ({ names }: { names: string[] }) => <i data-testid="plus">{names.join()}</i> }));
vi.mock('./AgentLookups', () => ({ AgentLookups: () => null }));
vi.mock('./TextSamplePreviewPanel', () => ({ TextSamplePreviewPanel: () => null }));
vi.mock('./DocumentSourcePicker', () => ({ DocumentSourcePicker: () => null }));

import { AgentSidebar } from './AgentSidebar';
import { AudioDiarizedConfigStep } from './AudioDiarizedConfigStep';
import { AutoMLConfigStep } from './AutoMLConfigStep';
import { ContextEngineeringConfigStep } from './ContextEngineeringConfigStep';
import { DocumentExtractorConfigStep } from './DocumentExtractorConfigStep';
import { DocumentExtractorSidebar } from './DocumentExtractorSidebar';
import { LlmJudgeConfigStep } from './LlmJudgeConfigStep';
import { MlflowInferenceConfigStep } from './MlflowInferenceConfigStep';
import { SqlTransformConfigStep } from './SqlTransformConfigStep';
import { VideoSceneConfigStep } from './VideoSceneConfigStep';

let keys: string[];
const project = (more = {}) => useProjectStore.setState({ currentProject: { id: 'p', components: [], graph: { nodes: [], edges: [] }, ...more } as any });
beforeEach(() => {
  keys = [];
  saveGuided.mockClear();
  project();
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ resources: [] }) })));
  vi.spyOn(assetsApi, 'knownSchemas').mockResolvedValue({} as any);
  vi.spyOn(connectionsApi, 'keys').mockImplementation(async () => ({ keys: keys.map((name) => ({ name, filled_in: true })) }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); useProjectStore.setState({ currentProject: null }); });
const show = (what: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{what}</QueryClientProvider>);
const settled = () => new Promise((r) => setTimeout(r, 30));

const SOURCE = { source: { kind: 'sql', sql: 'select 1', database_url_env_var: 'MY_KEY' } };
const knowledge = (steps: object[]) => ({ asset_name: 'kb', upstream_asset_key: 'docs', id_column: 'id', text_column: 'text', steps });
const EMBED = { id: 'embedded', op: 'embed', provider: 'openai', api_key_env_var: 'MY_KEY' };
const WRITE = { id: 'indexed', op: 'write_vector_store', provider: 'pinecone', collection_name: 'c', api_key_env_var: 'MY_KEY' };
const SORT = { id: 'classified', op: 'classify', candidate_labels: ['a', 'b'], mode: 'llm', model: 'claude-haiku-5-5', api_key_env_var: 'MY_KEY' };

const SCREENS: [string, ComponentType<any>, string, string, Record<string, any>][] = [
  ['who said what', AudioDiarizedConfigStep, 'HuggingFace token', 'HF_TOKEN', { diarization_backend: 'pyannote', source_path: '/a', upstream_asset_key: 'files', hf_token_env_var: 'MY_KEY' }],
  ['scenes', VideoSceneConfigStep, 'API key', 'GEMINI_API_KEY', { model: 'gemini/gemini-3.8-flash', upstream_asset_key: 'files', source_path: '/a', api_key_env_var: 'MY_KEY' }],
  ['a judge', LlmJudgeConfigStep, 'API key', 'ANTHROPIC_API_KEY', { model: 'claude-haiku-5-5', upstream_asset_key: 'answers', response_column: 'a', criteria: ['short'], api_key_env_var: 'MY_KEY' }],
  ['MLflow', MlflowInferenceConfigStep, 'MLflow address', 'MLFLOW_TRACKING_URI', { upstream_asset_key: 'rows', model_name: 'm', tracking_uri_env_var: 'MY_KEY' }],
  ['a learned model', AutoMLConfigStep, 'Connection string', 'WAREHOUSE_URL', { target_column: 't', state_path: '/s', ...SOURCE }],
  ['documents', DocumentExtractorConfigStep, 'API key', 'MISTRAL_API_KEY', { model: 'mistral/x', upstream_asset_key: 'files', input_column: 'path', output_fields: ['a'], api_key_env_var: 'MY_KEY' }],
  ['documents, own server', DocumentExtractorConfigStep, 'Server address', 'OLLAMA_API_BASE', { upstream_asset_key: 'files', input_column: 'path', output_fields: ['a'], api_base_env_var: 'MY_KEY' }],
  ['knowledge from a database', ContextEngineeringConfigStep, 'Connection string', 'DATABASE_URL', { ...knowledge([{ id: 'e', op: 'embed' }, { ...WRITE, provider: 'chromadb' }]), upstream_asset_key: undefined, ...SOURCE }],
  ['knowledge, sorting', ContextEngineeringConfigStep, 'API key for sorting', 'ANTHROPIC_API_KEY', knowledge([SORT, { id: 'e', op: 'embed' }, WRITE])],
  ['knowledge, searchable', ContextEngineeringConfigStep, 'API key for making it searchable', 'OPENAI_API_KEY', knowledge([EMBED, WRITE])],
  ['knowledge, kept in', ContextEngineeringConfigStep, 'API key for where it is kept', 'PINECONE_API_KEY', knowledge([EMBED, WRITE])],
];
const open = (Screen: ComponentType<any>, attributes: object) =>
  show(<Screen componentType="x" component={{ id: 'c', label: 'c', component_type: 'x', attributes }} onDone={() => {}} onClose={() => {}} />);
/** What is saved, with the variable's name taken out. */
const savedAs = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: /Save changes|Rebuild|Save/ }));
  await waitFor(() => expect(saveGuided).toHaveBeenCalled());
  const config = JSON.stringify(saveGuided.mock.calls.pop()![2]);
  saveGuided.mockClear();
  expect(config).toContain(`"${name}"`);
  return config.split(`"${name}"`).length - 1;
};

it.each(SCREENS)('%s: shows the saved key, saves it the same way, and takes another', async (_what, Screen, label, usual, attributes) => {
  keys = ['MY_KEY', 'OTHER_KEY'];
  open(Screen, attributes);
  const picker = await waitFor(() => within(screen.getByRole('group', { name: label })).getByRole<HTMLSelectElement>('combobox'));
  await waitFor(() => expect([...picker.options].map((o) => o.value)).toContain('OTHER_KEY'));
  expect(picker.value).toBe('MY_KEY');
  await savedAs('MY_KEY');
  fireEvent.change(picker, { target: { value: 'OTHER_KEY' } });
  expect(await savedAs('OTHER_KEY')).toBe(1);
  // Left empty, it goes by the service's usual name.
  fireEvent.change(picker, { target: { value: '' } });
  expect(within(screen.getByRole('group', { name: label })).getByTestId('plus').textContent).toContain(usual);
});

it.each(SCREENS)('%s: stays a plain box in a project on Dagster+', async (_what, Screen, label, _usual, attributes) => {
  project({ is_dagster_plus: true });
  open(Screen, attributes);
  await settled();
  expect(screen.queryByRole('group', { name: label })).toBeNull();
  const box = screen.getAllByDisplayValue('MY_KEY')[0] as HTMLInputElement;
  expect([box.tagName, box.type]).toEqual(['INPUT', 'text']);
  expect(connectionsApi.keys).not.toHaveBeenCalled();
});

it('leaves out a key that was left empty, and says which one is used then', async () => {
  open(LlmJudgeConfigStep, { model: 'claude-haiku-5-5', upstream_asset_key: 'answers', response_column: 'a', criteria: ['short'] });
  screen.getByText('Left empty, it uses ANTHROPIC_API_KEY.');
  fireEvent.click(screen.getByText('Save changes'));
  await waitFor(() => expect(saveGuided).toHaveBeenCalled());
  expect(saveGuided.mock.calls[0][2]).not.toHaveProperty('api_key_env_var');
});

it('keeps a pasted connection string as a key, and only then goes on', async () => {
  const keep = vi.spyOn(connectionsApi, 'keepKey').mockResolvedValue({ name: 'DATABASE_URL' });
  show(<SqlTransformConfigStep onConnected={() => {}} onClose={() => {}} />);
  fireEvent.click(screen.getByText('A connection string'));
  const box = await screen.findByPlaceholderText('Paste it here');
  fireEvent.change(box, { target: { value: 'postgresql://made-up' } });
  fireEvent.click(screen.getByText('Save key'));
  await waitFor(() => expect(within(screen.getByRole('group', { name: 'Connection string' })).getByRole<HTMLSelectElement>('combobox').value).toBe('DATABASE_URL'));
  expect(keep).toHaveBeenCalledWith('p', { component_type: 'database', field: 'database_url', value: 'postgresql://made-up' });
});

let now: Record<string, any>;
function Side({ of: Sidebar, start, type, properties }: { of: ComponentType<any>; start: object; type: string; properties?: object }) {
  const [attributes, set] = useState<Record<string, any>>(start);
  now = attributes;
  return <Sidebar attributes={attributes} onChange={(k: string, v: any) => set((was) => ({ ...was, [k]: v }))} componentType={type} properties={properties} />;
}
const picked = (label: string) => within(screen.getByRole('group', { name: label })).getByRole<HTMLSelectElement>('combobox');

it('an agent shows the key it uses by itself, and only saves one that is picked', async () => {
  keys = ['OTHER_KEY'];
  show(<Side of={AgentSidebar} start={{ model: 'gemini-3.8-flash' }} type="gemini_agent" properties={{ api_key_env_var: { default: 'GEMINI_API_KEY' } }} />);
  await screen.findByRole('option', { name: 'OTHER_KEY' });
  expect(picked('API key').value).toBe('GEMINI_API_KEY');
  expect(now).toEqual({ model: 'gemini-3.8-flash' });
  fireEvent.change(picked('API key'), { target: { value: 'OTHER_KEY' } });
  expect(now.api_key_env_var).toBe('OTHER_KEY');
});

it('the key of a server in an agent is written as before', async () => {
  keys = ['GITHUB_TOKEN', 'OTHER_KEY'];
  const server = { name: 'github', type: 'http', url: 'https://x.test', headers: { 'X-A': '1', Authorization: 'Bearer ${GITHUB_TOKEN}' } };
  show(<Side of={AgentSidebar} start={{ mcp_servers: [server] }} type="x.SomeAgent" />);
  await waitFor(() => expect(picked('Key of github').options.length).toBeGreaterThan(4));
  expect(picked('Key of github').value).toBe('GITHUB_TOKEN');
  fireEvent.change(picked('Key of github'), { target: { value: 'OTHER_KEY' } });
  expect(now.mcp_servers).toEqual([{ ...server, headers: { 'X-A': '1', Authorization: 'Bearer ${OTHER_KEY}' } }]);
});

it('a document step with the key itself in it points to a saved one', async () => {
  keys = ['MY_KEY', 'OTHER'];
  show(<Side of={DocumentExtractorSidebar} start={{ api_key: '${MY_KEY}' }} type="document_summarizer" properties={{ api_key: {} }} />);
  await screen.findByRole('option', { name: 'OTHER' });
  fireEvent.change(screen.getByDisplayValue('MY_KEY'), { target: { value: 'OTHER' } });
  expect(now).toEqual({ api_key: '{{ env.OTHER }}' });
  cleanup();
  keys = ['MY_KEY', 'OTHER_KEY'];
  show(<Side of={DocumentExtractorSidebar} start={{ api_key_env_var: 'MY_KEY' }} type="contract_extractor" />);
  await screen.findByRole('option', { name: 'OTHER_KEY' });
  fireEvent.change(picked('API key'), { target: { value: 'OTHER_KEY' } });
  expect(now).toEqual({ api_key_env_var: 'OTHER_KEY' });
});

it('an agent that runs any model switches its key with the provider; one of a single provider keeps it', async () => {
  const model = (value: string) => fireEvent.change(document.querySelector('input[list^=agent-models]')!, { target: { value } });
  show(<Side of={AgentSidebar} start={{ model: 'anthropic/claude-haiku-5-5', api_key_env_var: 'ANTHROPIC_API_KEY' }} type="litellm_agent" />);
  model('openai/gpt-5.4-mini');
  expect(now).toEqual({ model: 'openai/gpt-5.4-mini', api_key_env_var: 'OPENAI_API_KEY' });
  cleanup();
  show(<Side of={AgentSidebar} start={{ model: 'claude-haiku-5-5', api_key_env_var: 'ANTHROPIC_API_KEY' }} type="anthropic_agent" />);
  model('');
  expect(now.api_key_env_var).toBe('ANTHROPIC_API_KEY');
});

it('a document step writes the model where that step keeps it', () => {
  const model = (value: string) => fireEvent.change(document.querySelector('input[list=doc-extractor-models]')!, { target: { value } });
  show(<Side of={DocumentExtractorSidebar} start={{}} type="entity_extractor" properties={{ llm_model: {}, spacy_model: {}, api_key: {} }} />);
  model('claude-haiku-5-5');
  expect(now).toEqual({ llm_model: 'claude-haiku-5-5' });
  cleanup();
  show(<Side of={DocumentExtractorSidebar} start={{}} type="contract_extractor" properties={{ model: {} }} />);
  model('claude-haiku-5-5');
  expect(now).toEqual({ model: 'claude-haiku-5-5' });
});
