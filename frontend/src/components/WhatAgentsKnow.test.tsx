// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useProjectStore } from '@/hooks/useProject';
import { agentsApi, connectionsApi, knowledgeApi } from '@/services/api';
import { LEARN, toolSettings, lookupsIn } from '@/lib/agentLookups';
import { usage, WhatAgentsKnow, whoUses } from './WhatAgentsKnow';

const P = 'dagster_community_components.';
const KB = { id: 'kb', component_type: `${P}ContextEngineeringPipelineComponent`, attributes: { asset_name: 'help_docs', steps: [{ op: 'embed' }, { op: 'write_vector_store', provider: 'chromadb' }] } };
const tool = (more = {}) => ({ id: 'tool', component_type: `${P}KnowledgeSearchServerComponent`, attributes: { ...toolSettings([KB] as any, lookupsIn([KB] as any)[0]), ...more } });
const AGENT = { name: 'Help desk', attributes: { steps: [{ id: 'look', op: 'claude_code', mcp_servers: [{ server_resource_key: 'help_docs_lookup' }] }] } };
const USE = { asset_key: 'help_docs', receipts: 12, rated_receipts: 4, good_receipts: 3, last_retrieved_at: null, failing_chunks: [{ chunk_id: 'p1', retrievals: 5, rated: 3, mean_outcome: -1 }], failing_chunk_count: 1 };
const show = (components: any[], agents = [AGENT]) => {
  useProjectStore.setState({ currentProject: { id: 'p', components, graph: { nodes: [], edges: [] } } as any });
  return render(<QueryClientProvider client={new QueryClient()}><WhatAgentsKnow agents={agents} days={30} onOpen={() => {}} /></QueryClientProvider>);
};

beforeEach(() => {
  vi.spyOn(connectionsApi, 'keys').mockResolvedValue({ keys: [{ name: 'OPENAI_API_KEY', filled_in: true }] });
  vi.spyOn(agentsApi, 'knowledgeChecks').mockResolvedValue({ ready: true, asset: null, runs: [] });
  vi.spyOn(knowledgeApi, 'use').mockResolvedValue({ status: 'ok', detail: '', knowledge_bases: [USE] });
  vi.spyOn(knowledgeApi, 'read').mockImplementation(async (_p, _a, op) => ({ status: 'ok', total: 2, passages: op === 'search' ? [{ id: 'p2', text: 'We ship in 2 days.', title: 'Shipping', source: '', url: null }] : [{ id: 'p1', text: 'Return it within 14 days.', title: 'Returns', source: 'a', url: null }, { id: 'p2', text: 'We ship in 2 days.', title: 'Shipping', source: 'b', url: null }] }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('says who uses it, how that goes, and which passage leads them wrong', async () => {
  show([KB, tool()]);
  await screen.findByText(/Used by Help desk\. Looked up 12 times in the last 30 days\. 3 of the 4 answers you rated were good/);
  await screen.findByText(/This keeps leading to answers that weren’t good/);
  expect((await screen.findAllByText('Return it within 14 days.')).length).toBeGreaterThan(0);
  expect(screen.queryByText('Keep track')).toBeNull();
  expect(screen.getByRole('button', { name: 'Learn from ratings' })).toBeTruthy();
  expect(screen.queryByText(/no longer get what/)).toBeNull();
});

it('looks something up the way an agent would', async () => {
  show([KB, tool()]);
  fireEvent.change(await screen.findByLabelText(/^Ask Help docs/), { target: { value: 'How fast is delivery?' } });
  fireEvent.click(screen.getByRole('button', { name: 'Look' }));
  await screen.findByText('We ship in 2 days.');
});

it('offers to keep track when its search tool was set up before that', async () => {
  show([KB, tool({ receipts_db_path: null })]);
  await screen.findByRole('button', { name: 'Keep track' });
});

it('says what learning does once it is on', async () => {
  show([{ ...KB, attributes: { ...KB.attributes, receipts: { resource_key: 'r', ...LEARN } } }, tool()]);
  await screen.findByText(/Agents no longer get what was used at least 5 times/);
  expect(screen.queryByRole('button', { name: 'Learn from ratings' })).toBeNull();
});

it('says what to do when nobody uses it, and when there is none', async () => {
  show([KB], [{ name: 'Other', attributes: { steps: [] } } as any]);
  await screen.findByText(/No agent uses it yet/);
  cleanup();
  show([]);
  screen.getByText(/Agents only know what their AI model knows/);
  cleanup();
  expect(show([], []).container.innerHTML).toBe('');
});

it('opens the guided form', async () => {
  show([KB]);
  fireEvent.click(screen.getByRole('button', { name: 'Add knowledge' }));
  await screen.findByText(/split into short passages/, {}, { timeout: 4000 });
});

it('counts in plain words', () => {
  expect(whoUses([AGENT], [KB, tool()] as any, lookupsIn([KB] as any)[0])).toEqual(['Help desk']);
  expect(usage(undefined, 7)).toBe('Nothing was looked up in it in the last 7 days');
  expect(usage({ ...USE, receipts: 1, rated_receipts: 1, good_receipts: 1 }, 7)).toBe('Looked up once in the last 7 days. The answer you rated was good');
  expect(usage({ ...USE, receipts: 2, rated_receipts: 2, good_receipts: 0 }, 7)).toBe('Looked up twice in the last 7 days. None of the 2 answers you rated were good');
});
