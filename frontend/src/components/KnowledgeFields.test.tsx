// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { connectionsApi } from '@/services/api';
import { firstModel, ModelFields, savedInstead, type ModelChoice } from './KnowledgeFields';

vi.mock('@/hooks/useClaudeHere', () => ({ useClaudeHere: () => ({ found: false, ready: false }) }));
vi.mock('./ConnectionField', () => ({ ConnectionField: () => null }));
vi.mock('./SavedKeyField', () => ({ SavedKeyField: () => null }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const show = (value: ModelChoice) => {
  useProjectStore.setState({ currentProject: { id: 'p', components: [], graph: { nodes: [], edges: [] } } as any });
  vi.spyOn(connectionsApi, 'keys').mockResolvedValue({ keys: [{ name: 'OPENAI_API_KEY', filled_in: false }, { name: 'ANTHROPIC_API_KEY', filled_in: true }] });
  const change = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}><ModelFields value={value} onChange={change} /></QueryClientProvider>);
  return change;
};

it('starts with an AI whose key is saved', async () => {
  const change = show(firstModel([]));
  await waitFor(() => expect(change).toHaveBeenCalledWith({ connection: '', provider: 'anthropic', model: 'claude-haiku-5-5', apiKeyEnvVar: 'ANTHROPIC_API_KEY' }));
});

it('leaves an agent that is there already as it is', async () => {
  const { guess: _, ...chosen } = firstModel([]);
  const change = show(chosen);
  await new Promise((r) => setTimeout(r, 30));
  expect(change).not.toHaveBeenCalled();
});

it('keeps the guess when its key is there, when somebody changed it, or when no other key is', () => {
  const guess = firstModel([]);
  expect(savedInstead(guess, ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'])).toBeNull();
  expect(savedInstead({ ...guess, model: 'gpt-4.1' }, ['ANTHROPIC_API_KEY'])).toBeNull();
  expect(savedInstead(guess, ['SLACK_BOT_TOKEN'])).toBeNull();
});
