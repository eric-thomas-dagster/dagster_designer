// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { agentsApi } from '@/services/api';
import { DeployedMemory } from './DeployedMemory';
import { DeployedRules } from './DeployedParts';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const agent = { name: 'helper', code_location: 'shop', assets: ['helper_answer'], steps: [] } as any;
const show = (what: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{what}</QueryClientProvider>);
const settings = (more = {}) => vi.spyOn(agentsApi, 'deployedSettings').mockResolvedValue({ asset_name_prefix: 'helper', steps: [{ id: 'answer', op: 'llm_call', system_prompt: 'Be kind.' }], ...more });

it('asks where to keep it, and drafts the step that remembers', async () => {
  settings();
  vi.spyOn(agentsApi, 'deployedMemory').mockResolvedValue({ server: 'agent_memory', where: null });
  const draft = vi.spyOn(agentsApi, 'draftDeployedMemory').mockResolvedValue({} as any);
  show(<DeployedMemory projectId="p" agent={agent} />);
  fireEvent.click(await screen.findByText('Let it remember people'));
  fireEvent.change(screen.getByLabelText('Where to keep it'), { target: { value: 's3://b/m' } });
  fireEvent.click(screen.getByText('Save as a draft'));
  await waitFor(() => expect(draft).toHaveBeenCalled());
  const body = draft.mock.calls[0][1] as any;
  expect(body).toMatchObject({ code_location: 'shop', agent: 'helper', storage_uri: 's3://b/m' });
  expect(JSON.stringify(body.steps)).toContain('"server_resource_key":"agent_memory"');
  expect(body.steps[0].system_prompt).toMatch(/^Be kind\.[^]*remember/);
});

it('limits of a live agent are saved as a draft, with the rest of it as it was', async () => {
  settings();
  const draft = vi.spyOn(agentsApi, 'draftDeployed').mockResolvedValue({} as any);
  show(<DeployedRules projectId="p" agent={agent} />);
  fireEvent.click(await screen.findByText('Set limits'));
  fireEvent.change(screen.getByLabelText('Most one run may spend, in dollars'), { target: { value: '2' } });
  fireEvent.click(screen.getByText('Save as a draft'));
  await waitFor(() => expect(draft).toHaveBeenCalled());
  const { attributes } = draft.mock.calls[0][1];
  expect(attributes.asset_name_prefix).toBe('helper');
  expect(JSON.stringify(attributes.policy)).toContain('2');
});
