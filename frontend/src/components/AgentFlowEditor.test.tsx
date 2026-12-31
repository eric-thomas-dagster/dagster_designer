// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { connectionsApi } from '@/services/api';
import { FlowInput, FlowModel } from './AgentFlowEditor';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const agent = { asset_name_prefix: 'note', source: { kind: 'literal', text: 'Hi' }, steps: [{ id: 'answer', op: 'llm_call', source: 'source', model: 'gpt-5.4-mini', api_key_env_var: 'OPENAI_API_KEY' }] };
const show = (what: ReactNode) => {
  useProjectStore.setState({ currentProject: { id: 'p', components: [], graph: { nodes: [], edges: [] } } as any });
  return render(<QueryClientProvider client={new QueryClient()}>{what}</QueryClientProvider>);
};
const key = (filled_in: boolean) => vi.spyOn(connectionsApi, 'keys').mockResolvedValue({ keys: [{ name: 'OPENAI_API_KEY', filled_in }] } as any);

it('names the AI model in one line while its key is there', async () => {
  key(true);
  show(<FlowModel attributes={agent} onChange={() => {}} />);
  await screen.findByText(/OpenAI, gpt-5\.4-mini/);
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.queryByLabelText('AI provider')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Change' }));
  expect(screen.getByLabelText('AI provider')).toBeTruthy();
});

it('opens by itself when the key is missing', async () => {
  key(false);
  show(<FlowModel attributes={agent} onChange={() => {}} />);
  expect(await screen.findByText(/is still empty/)).toBeTruthy();
});

it('keeps what can start it out of the way, unless something does', () => {
  show(<FlowInput attributes={agent} onChange={() => {}} />);
  expect(screen.queryByRole('button', { name: 'A Slack message' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Start it by itself/ }));
  expect(screen.getByRole('button', { name: 'A Slack message' })).toBeTruthy();
  cleanup();
  show(<FlowInput attributes={{ ...agent, source: { kind: 'slack', connection: '', channels: [], listens: 'mention' } }} onChange={() => {}} />);
  expect(screen.getByRole('button', { name: 'A Slack message' }).getAttribute('aria-pressed')).toBe('true');
});
