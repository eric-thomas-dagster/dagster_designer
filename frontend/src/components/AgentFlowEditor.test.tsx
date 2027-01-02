// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { connectionsApi } from '@/services/api';
import { showAgentProblem } from '@/lib/agentProblems';
import { LiveAgent } from '@/lib/liveAgent';
import { AgentFlowEditor, FlowInput, FlowModel } from './AgentFlowEditor';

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

const several = {
  ...agent, steps: [
    { ...agent.steps[0], id: 'look', system_prompt: 'Look at it' },
    { ...agent.steps[0], id: 'reply', source: 'look', system_prompt: 'Reply to it' },
  ],
};
function Editor({ start }: { start: Record<string, any> }) {
  const [attributes, setAttributes] = useState(start);
  return <AgentFlowEditor attributes={attributes} onChange={setAttributes} />;
}
const tab = (name: RegExp) => screen.getByRole('tab', { name });

it('keeps an agent of one step on one page', () => {
  key(true);
  show(<Editor start={{ ...agent, steps: [{ ...agent.steps[0], system_prompt: 'Say hi' }] }} />);
  expect(screen.queryByRole('tab')).toBeNull();
  screen.getByLabelText('Text that goes in');
  screen.getByLabelText('Instructions');
  screen.getByLabelText('Send it to');
});

it('has parts with several steps, and keeps what was typed in each', () => {
  key(true);
  show(<Editor start={several} />);
  expect(tab(/^Steps$/).getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByRole('textbox', { name: 'Text that goes in' })).toBeNull();
  fireEvent.click(tab(/^Starts with$/));
  fireEvent.click(screen.getByRole('button', { name: 'Start it by itself instead' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Text that goes in' }), { target: { value: 'Something else' } });
  fireEvent.click(tab(/^Answer and AI$/));
  screen.getByRole('heading', { name: 'Send it to' });
  fireEvent.click(tab(/^Starts with$/));
  expect((screen.getByRole('textbox', { name: 'Text that goes in' }) as HTMLTextAreaElement).value).toBe('Something else');
  screen.getByRole('button', { name: 'A Slack message' });
});

it('opens at what is still to do, and says what is missing in a part that is closed', () => {
  key(true);
  show(<Editor start={{ ...several, source: { kind: 'literal', text: '' }, steps: [several.steps[0], { ...several.steps[1], system_prompt: '' }] }} />);
  expect(tab(/^Starts with, still to do$/).getAttribute('aria-selected')).toBe('true');
  screen.getByText(/Still to do: Say what "Reply" should do/);
  fireEvent.click(screen.getByRole('button', { name: 'Show me' }));
  expect(tab(/^Steps, still to do$/).getAttribute('aria-selected')).toBe('true');
  // The step it is about is open now, so what is left is in the first part.
  fireEvent.change(screen.getByRole('textbox', { name: 'Instructions' }), { target: { value: 'Reply' } });
  expect(tab(/^Steps$/)).toBeTruthy();
  screen.getByText(/Still to do: Say what goes in/);
});

it('goes to what Save complains about', async () => {
  key(true);
  show(<Editor start={{ ...several, slack_reply: { step: 'reply', connection: 'slack', channel: '' } }} />);
  fireEvent.click(tab(/^Steps$/));
  act(() => showAgentProblem('Fill in the Slack channel it posts to.'));
  expect(tab(/^Answer and AI/).getAttribute('aria-selected')).toBe('true');
});

it('says that the key is missing while its part is closed', async () => {
  key(false);
  show(<Editor start={several} />);
  await screen.findByText(/Still to do: The key of its AI model is still empty/);
});

it('goes into parts at the second step, and stays with that step', () => {
  key(true);
  show(<Editor start={{ ...agent, source: { kind: 'literal', text: '' }, steps: [{ ...agent.steps[0], system_prompt: 'Say hi' }] }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Add a step' }));
  fireEvent.click(within(screen.getByRole('group', { name: 'Add a step' })).getAllByRole('button')[1]);
  expect(tab(/^Steps/).getAttribute('aria-selected')).toBe('true');
});

it('only offers what is in the chosen project on Dagster+', () => {
  const asset = (key: string, code_location: string) => ({ id: key, node_kind: 'asset', data: { asset_key: key, code_location } });
  useProjectStore.setState({ currentProject: { id: 'p', is_dagster_plus: true, components: [], graph: { nodes: [asset('other', 'bot'), asset('sales', 'shop')], edges: [] } } as any });
  const changed = vi.fn();
  const form = (place: string) => <QueryClientProvider client={new QueryClient()}><LiveAgent.Provider value={place}><FlowInput attributes={{ ...agent, source: { kind: 'upstream_asset', upstream_asset_key: '' } }} onChange={changed} /></LiveAgent.Provider></QueryClientProvider>;
  const { rerender } = render(form('shop'));
  expect([...screen.getByRole<HTMLSelectElement>('combobox', { name: 'Table or file to read' }).options].map((o) => o.value)).toEqual(['sales']);
  rerender(form(''));
  expect(screen.getByText('Pick which project it goes in first.')).toBeTruthy();
});
