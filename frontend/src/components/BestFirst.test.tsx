// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { lookupsIn, toolSettings } from '@/lib/agentLookups';
import { connectionsApi } from '@/services/api';
import { BestFirst } from './BestFirst';

const h = vi.hoisted(() => ({ add: vi.fn(), confirm: vi.fn(), update: vi.fn() }));
vi.mock('@/lib/addStep', () => ({ addStep: h.add }));
vi.mock('./KeyFromPlus', () => ({ KeyFromPlus: ({ names }: { names: string[] }) => <i data-testid="plus">{names.join()}</i> }));
vi.mock('./Notifications', () => ({ confirmDialog: h.confirm }));
vi.mock('@/lib/libraryVersion', () => ({ useUpgradeLibrary: () => ({ mutateAsync: h.update }) }));

const P = 'dagster_community_components.';
const KB = { id: 'kb', component_type: `${P}ContextEngineeringPipelineComponent`, attributes: { asset_name: 'docs', steps: [{ op: 'embed' }, { op: 'write_vector_store', provider: 'chromadb' }] } };
const STORE = { id: 's', component_type: `${P}ContextReceiptStoreComponent`, attributes: { resource_key: 'context_receipts', database_path: './r.sqlite3' } };
const [lookup] = lookupsIn([KB]);
const tool = (more = {}) => ({ id: 'tool', component_type: `${P}KnowledgeSearchServerComponent`, attributes: { ...toolSettings([KB, STORE], lookup), ...more } });
const saved = vi.fn();
const show = (keys: string[], more = {}) => {
  vi.spyOn(connectionsApi, 'keys').mockResolvedValue({ keys: keys.map((name) => ({ name, filled_in: true })) });
  render(<QueryClientProvider client={new QueryClient()}><BestFirst projectId="p" lookup={lookup} components={[KB, STORE, tool(more)]} onSaved={saved} /></QueryClientProvider>);
};
const library = (installed: string, latest = '0.10.339') => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ installed, latest }) })));

beforeEach(() => {
  library('0.10.339');
  h.add.mockReset().mockResolvedValue({ assets_regenerated: true });
  h.confirm.mockReset(); h.update.mockReset(); saved.mockReset();
  useProjectStore.setState({ loadProject: vi.fn(async () => {}) } as any);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const pick = () => screen.findByRole<HTMLSelectElement>('combobox');

it('offers the AIs whose key is saved, and none to begin with', async () => {
  show(['ANTHROPIC_API_KEY', 'COHERE_API_KEY', 'SOMETHING_ELSE']);
  expect([...(await pick()).options].map((o) => o.value)).toEqual(['', 'cohere/rerank-v3.5', 'llm/anthropic/claude-haiku-5-5']);
  expect((await pick()).value).toBe('');
});

it('saves the one that is picked in the search agents use', async () => {
  show(['ANTHROPIC_API_KEY']);
  fireEvent.change(await pick(), { target: { value: 'llm/anthropic/claude-haiku-5-5' } });
  await waitFor(() => expect(saved).toHaveBeenCalled());
  expect(h.add).toHaveBeenCalledWith('p', 'knowledge_search_server', expect.objectContaining({ mcp_server_resource_key: 'docs_lookup', rerank_model: 'llm/anthropic/claude-haiku-5-5', rerank_api_key_env_var: 'ANTHROPIC_API_KEY' }), true);
});

it('takes it out again', async () => {
  show(['ANTHROPIC_API_KEY'], { rerank_model: 'llm/anthropic/claude-haiku-5-5', rerank_api_key_env_var: 'ANTHROPIC_API_KEY' });
  expect((await pick()).value).toBe('llm/anthropic/claude-haiku-5-5');
  fireEvent.change(await pick(), { target: { value: '' } });
  await waitFor(() => expect(saved).toHaveBeenCalled());
  expect(Object.keys(h.add.mock.calls[0][2]).filter((k) => k.startsWith('rerank'))).toEqual([]);
});

it('stays on when the search tool is saved for another reason', () => {
  const on = { rerank_model: 'cohere/rerank-v3.5', rerank_api_key_env_var: 'COHERE_API_KEY' };
  expect(toolSettings([KB, STORE, tool(on)], lookup)).toMatchObject(on);
  expect(toolSettings([KB, STORE, tool()], lookup)).not.toHaveProperty('rerank_model');
});

it('asks before the library is updated, and changes nothing on a no', async () => {
  library('0.10.330');
  h.confirm.mockResolvedValue(false);
  show(['ANTHROPIC_API_KEY']);
  fireEvent.change(await pick(), { target: { value: 'llm/anthropic/claude-haiku-5-5' } });
  await waitFor(() => expect(h.confirm).toHaveBeenCalled());
  expect(h.update).not.toHaveBeenCalled();
  expect(h.add).not.toHaveBeenCalled();
});

it('says what is needed when there is no key, or it went missing', async () => {
  show([]);
  await screen.findByText(/Save the key of one in this project/);
  expect(screen.getByTestId('plus').textContent).toContain('ANTHROPIC_API_KEY');
  cleanup();
  show([], { rerank_model: 'cohere/rerank-v3.5', rerank_api_key_env_var: 'COHERE_API_KEY' });
  await screen.findByText(/COHERE_API_KEY isn’t filled in here, so searches stop/);
  expect(screen.getByTestId('plus').textContent).toBe('COHERE_API_KEY');
});
