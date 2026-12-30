// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentRules } from './AgentRules';

afterEach(cleanup);

it('shows what has no limit, and saves the limits a person sets', async () => {
  const agent: any = { id: 'note', component_type: 'dagster_community_components.AgenticPipelineComponent', attributes: { asset_name_prefix: 'note', steps: [{ id: 'answer', op: 'llm_call', source: 'source', api_key_env_var: 'OPENAI_API_KEY' }, { id: 'approval', op: 'approve', source: 'answer' }] } };
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(<QueryClientProvider client={new QueryClient()}><AgentRules components={[agent]} agent={agent} onSave={onSave} onPicture={() => undefined} /></QueryClientProvider>);
  expect(screen.getAllByText('No limit').length).toBe(3);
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
  expect(onSave).toHaveBeenCalledWith({ budget: { max_cost_usd: 0.05 }, network: { allow_hosts: [] }, env: { allow: ['OPENAI_API_KEY'] } });
});

it('says what a Claude step may do on this computer', () => {
  const step = { id: 'answer', op: 'claude_code', allowed_tools: ['Read', 'Glob', 'Grep', 'Bash(python *)', 'Bash(python3 *)'], working_directory: '/shop', env_vars: [], allowed_domains: [] };
  const agent: any = { id: 'r', component_type: 'dagster_community_components.AgenticPipelineComponent', attributes: { asset_name_prefix: 'refund', steps: [step] } };
  render(<QueryClientProvider client={new QueryClient()}><AgentRules components={[agent]} agent={agent} onSave={vi.fn()} onPicture={() => undefined} /></QueryClientProvider>);
  screen.getByText(/Read the files in its folder\. Run only python, python3/);
  screen.getByText('Its commands: none');
  screen.getByText('None');
});
