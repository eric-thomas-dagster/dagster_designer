// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentRules } from './AgentRules';
import { agentsApi } from '@/services/api';

afterEach(cleanup);

it('shows what has no limit, and saves the limits a person sets', async () => {
  const agent: any = { id: 'note', component_type: 'dagster_community_components.AgenticPipelineComponent', attributes: { asset_name_prefix: 'note', steps: [{ id: 'answer', op: 'llm_call', source: 'source', api_key_env_var: 'OPENAI_API_KEY' }, { id: 'approval', op: 'approve', source: 'answer' }] } };
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(<QueryClientProvider client={new QueryClient()}><AgentRules components={[agent]} agent={agent} onSave={onSave} onPicture={() => undefined} /></QueryClientProvider>);
  expect(screen.getAllByText('No limit').length).toBe(1);
  expect(screen.queryByText('Most one run may spend')).toBeNull();
  screen.getByText(/None\. It only reads what goes in/);
  fireEvent.click(screen.getByRole('button', { name: 'Set limits' }));
  const spend = screen.getByLabelText('Most one run may spend, in dollars');
  fireEvent.change(spend, { target: { value: '-1' } });
  screen.getByText(/Use a number above zero/);
  fireEvent.change(spend, { target: { value: '0.05' } });
  fireEvent.click(screen.getByLabelText(/Only these/));
  fireEvent.click(screen.getByLabelText(/Only the ones its steps use: OPENAI_API_KEY/));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => screen.getByRole('button', { name: 'Set limits' }));
  expect(onSave).toHaveBeenCalledWith({ budget: { max_cost_usd: 0.05 }, network: { allow_hosts: [] }, env: { allow: ['OPENAI_API_KEY'] } }, undefined);
});

it('says what a Claude step may do on this computer', () => {
  const step = { id: 'answer', op: 'claude_code', allowed_tools: ['Read', 'Glob', 'Grep', 'Bash(python *)', 'Bash(python3 *)'], working_directory: '/shop', env_vars: [], allowed_domains: [] };
  const agent: any = { id: 'r', component_type: 'dagster_community_components.AgenticPipelineComponent', attributes: { asset_name_prefix: 'refund', steps: [step] } };
  render(<QueryClientProvider client={new QueryClient()}><AgentRules components={[agent]} agent={agent} onSave={vi.fn()} onPicture={() => undefined} /></QueryClientProvider>);
  screen.getByText(/Read the files in its folder\. Run only python, python3/);
  screen.getByText('Its commands: none');
  screen.getByText('None');
});

it('lets a person choose whether it tries again, and names the steps that would do things twice', async () => {
  vi.spyOn(agentsApi, 'retries').mockResolvedValue({ can: true, twice: ['send_mail'] });
  const agent: any = { id: 'note', component_type: 'x.AgenticPipelineComponent', attributes: { asset_name_prefix: 'note', steps: [{ id: 'send_mail', op: 'mcp_call' }] } };
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(<QueryClientProvider client={new QueryClient()}><AgentRules projectId="p" components={[agent]} agent={agent} onSave={onSave} /></QueryClientProvider>);
  await screen.findByText('It stops');
  fireEvent.click(screen.getByRole('button', { name: 'Set limits' }));
  fireEvent.change(screen.getByLabelText('When something breaks'), { target: { value: '2' } });
  screen.getByText(/Send mail would do all of its work again/);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith({}, { retry_policy_max_retries: 2, retry_policy_delay_seconds: 30, retry_policy_backoff: 'exponential' }));
});

it('says nothing about trying again when the library can\u2019t', async () => {
  const asked = vi.spyOn(agentsApi, 'retries').mockResolvedValue({ can: false, twice: [] });
  const agent: any = { id: 'note', component_type: 'x.AgenticPipelineComponent', attributes: { asset_name_prefix: 'note', steps: [] } };
  render(<QueryClientProvider client={new QueryClient()}><AgentRules projectId="q" components={[agent]} agent={agent} onSave={vi.fn()} /></QueryClientProvider>);
  await waitFor(() => expect(asked).toHaveBeenCalledWith('q', 'note'));
  expect(screen.queryByText('When something breaks')).toBeNull();
});
