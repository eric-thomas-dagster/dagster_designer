// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { LiveAgent } from '@/lib/liveAgent';
import { agentsApi, authoredApi, connectionsApi } from '@/services/api';
import { AgentFlowEditor } from './AgentFlowEditor';
import { EditLiveAgent } from './EditLiveAgent';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const agent = { name: 'note', code_location: 'shop', assets: [], steps: [] } as any;
const settings = { asset_name_prefix: 'note', source: { kind: 'literal', text: '{input}' }, steps: [{ id: 'answer', op: 'tool_use_loop', source: 'source', model: 'gpt-5.4-mini', api_key_env_var: 'OPENAI_API_KEY' }] };

it('opens the settings its repository has', async () => {
  vi.spyOn(agentsApi, 'deployedSettings').mockResolvedValue(settings);
  vi.spyOn(authoredApi, 'libraryType').mockResolvedValue({ type: 'dagster_community_components.AgenticPipelineComponent', schema: {} } as any);
  const onEdit = vi.fn();
  render(<EditLiveAgent projectId="p" agent={agent} onEdit={onEdit} className="" />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit Note' }));
  await waitFor(() => expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ changes: 'note', isAgent: true, location: 'shop', initialAttributes: settings })));
});

it('offers the sign-in it takes', async () => {
  vi.spyOn(agentsApi, 'deployedSettings').mockRejectedValue({ response: { data: { detail: 'Sign in to GitHub first (Settings, GitHub).' } } });
  vi.spyOn(authoredApi, 'libraryType').mockResolvedValue({ type: 'x', schema: {} } as any);
  const onEdit = vi.fn();
  render(<EditLiveAgent projectId="p" agent={agent} onEdit={onEdit} className="" />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit Note' }));
  expect(await screen.findByRole('button', { name: 'Sign in to GitHub' })).toBeTruthy();
  expect(onEdit).not.toHaveBeenCalled();
});

it('has the tools of its code location, and nothing that only works on this computer', async () => {
  const live = (name: string, code_location: string) => ({ name, code_location, service: name, about: '', for_agents: true, keys: [], steps: [], pipelines: [], automations: [], inside: [] });
  vi.spyOn(connectionsApi, 'live').mockResolvedValue({ connections: [live('orders_mcp', 'shop'), live('other_mcp', 'elsewhere')] });
  vi.spyOn(connectionsApi, 'keys').mockResolvedValue({ keys: [] } as any);
  useProjectStore.setState({ currentProject: { id: 'p', is_dagster_plus: true, components: [], graph: { nodes: [], edges: [] } } as any });
  const onChange = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}><LiveAgent.Provider value="shop"><AgentFlowEditor attributes={settings} onChange={onChange} output={false} /></LiveAgent.Provider></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('checkbox', { name: /Orders mcp/ }));
  expect(JSON.stringify(onChange.mock.calls[0][0].steps)).toContain('orders_mcp');
  expect(onChange.mock.calls[0][0].source).toEqual(settings.source); // shown as typed in when it runs, saved as it was
  expect(screen.getByRole('button', { name: 'Typed in when I run it' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByText(/Other mcp/)).toBeNull();
  expect(screen.queryByText('See what it does')).toBeNull();
  expect(screen.queryByRole('button', { name: /Start it by itself/ })).toBeNull();
  expect(screen.queryByText(/is still empty/)).toBeNull();
});
