// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentAsking } from './AgentAsking';
import { agentsApi, type AgentAsking as Asking } from '@/services/api';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const desk: any = { id: 'desk', component_type: 'x.AgenticPipelineComponent', attributes: { asset_name_prefix: 'desk', steps: [{ id: 'sort', op: 'classify' }, { id: 'answer', op: 'llm_call', source: 'source' }] } };
const rules: any = { id: 'rules', component_type: 'x.AgenticPipelineComponent', attributes: { asset_name_prefix: 'shop rules', steps: [] } };
const show = (now: Partial<Asking>, agent = desk) => {
  vi.spyOn(agentsApi, 'asking').mockResolvedValue({ can: true, takes_questions: true, about: null, server: 'ask_agents', others: [{ component: 'rules', about: 'Returns' }], asked_by: [], ...now });
  const onSteps = vi.fn().mockResolvedValue(undefined), onChanged = vi.fn().mockResolvedValue(undefined);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AgentAsking projectId="p" agents={[desk, rules]} agent={agent} nameOf={(a) => String(a.attributes?.asset_name_prefix)} onSteps={onSteps} onPicture={() => undefined} onChanged={onChanged} /></QueryClientProvider>);
  return { onSteps, onChanged };
};

it('lets the others ask it, for what a person writes', async () => {
  const set = vi.spyOn(agentsApi, 'setAsking').mockResolvedValue({} as Asking);
  const { onChanged } = show({});
  fireEvent.click(await screen.findByRole('button', { name: 'Let others ask it' }));
  fireEvent.change(screen.getByLabelText(/What should they come to it for/), { target: { value: ' Greeting people ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(set).toHaveBeenCalledWith('p', 'desk', { about: 'Greeting people', name: 'desk' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
});

it('gives the step that can use tools the way to ask, and takes it away', async () => {
  const { onSteps } = show({});
  fireEvent.click(await screen.findByRole('button', { name: 'Let it ask shop rules' }));
  await waitFor(() => expect(onSteps).toHaveBeenCalled());
  const steps = onSteps.mock.calls[0][0];
  expect(steps[0]).toEqual(desk.attributes.steps[0]);
  expect(steps[1]).toMatchObject({ op: 'tool_use_loop', mcp_servers: [{ server_resource_key: 'ask_agents' }] });
  cleanup();
  const after = show({}, { ...desk, attributes: { ...desk.attributes, steps } });
  await screen.findByText(/Yes: shop rules/);
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  await waitFor(() => expect(after.onSteps.mock.calls[0][0][1].mcp_servers).toEqual([]));
});

it('says what is missing, and nothing at all with an older library', async () => {
  show({ takes_questions: false, others: [{ component: 'rules', about: null }] });
  await screen.findByText(/It isn’t asked anything yet/);
  screen.getByText(/let others ask that one first/);
  cleanup();
  show({ can: false });
  await waitFor(() => expect(agentsApi.asking).toHaveBeenCalled());
  expect(screen.queryByText('Working with other agents')).toBeNull();
});
