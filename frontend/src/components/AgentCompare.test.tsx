// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentsApi } from '@/services/api';
import { AgentCompare, totalOf } from './AgentCompare';

afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });
const agent = { asset_name_prefix: 'brief', source: { kind: 'literal', text: 'go' }, steps: [{ id: 'answer', op: 'claude_code', source: 'source', system_prompt: 'Write.', allowed_tools: [] }] };

describe('comparing two AIs', () => {
  it('shows both answers with their cost, takes a vote, and can use the other one', async () => {
    const asked: any[] = [], onUse = vi.fn();
    vi.spyOn(agentsApi, 'tryStart').mockImplementation(async (_p, a) => { asked.push(a); return a.steps[0].model ?? 'own'; });
    vi.spyOn(agentsApi, 'tryStatus').mockImplementation(async (id) => ({ id, state: 'done', error: null, steps: { answer: { state: 'done', text: `by ${id}`, seconds: 2, cost: 0, plan: true, price: id === 'claude-haiku-5-5' ? 0.02 : 0.2 } } }));
    render(<QueryClientProvider client={new QueryClient()}><AgentCompare projectId="p" attributes={agent} earlier={[]} look needs="Something" typed="what I just tried" onUse={onUse} onClose={() => undefined} /></QueryClientProvider>);
    expect((screen.getByLabelText('Example 1') as HTMLTextAreaElement).value).toBe('what I just tried');
    fireEvent.change(screen.getByLabelText('Example 1'), { target: { value: 'one' } });
    fireEvent.click(screen.getByLabelText('Remove example 2'));
    fireEvent.change(screen.getByLabelText('Compared with'), { target: { value: 'ai:claude_code:claude-haiku-5-5' } });
    fireEvent.click(screen.getByRole('button', { name: /Try them/ }));
    await waitFor(() => screen.getByText('by claude-haiku-5-5'));
    expect(asked.map((a) => a.steps[0].model)).toEqual([undefined, 'claude-haiku-5-5']);
    expect(screen.getAllByText(/on your plan, \$0\.20 with a key/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole('button', { name: /This one is better/ })[1]);
    screen.getByText('Better on 1 of 1');
    fireEvent.click(screen.getByRole('button', { name: 'Use Claude Haiku 5.5' }));
    expect(onUse.mock.calls[0][0][0]).toMatchObject({ op: 'claude_code', model: 'claude-haiku-5-5', system_prompt: 'Write.' });
  });
  it('adds up only what finished', () => {
    expect(totalOf([{ state: 'done', seconds: 2, cost: 0.01, tokens: 1500 }, { state: 'done', seconds: 3, cost: 0.02, tokens: 600 }, { state: 'failed', error: 'x' }])).toBe('5 s · $0.03 · 2k tokens');
    expect(totalOf([undefined])).toBeNull();
  });
});
