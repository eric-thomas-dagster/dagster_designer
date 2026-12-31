// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentMemory, TOLD } from './AgentMemory';
import * as notifications from './Notifications';
import { agentsApi, type AgentMemory as Memory } from '@/services/api';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const NONE: Memory = { can: true, server: 'agent_memory', where: null, here: false, people: [], problem: null };
const KEPT: Memory = { ...NONE, where: '{{ project_root }}/agent_memory', here: true, people: [
  { key: 'k1', person: 'U1', from: 'slack/user', facts: [{ id: 'f1', fact: 'Is called Ada', at: 1 }, { id: 'f2', fact: 'Likes tea', at: 2 }] },
  { key: 'k2', person: 'me', from: 'person', facts: [{ id: 'f3', fact: 'Works late', at: 3 }] },
] };
const steps = [{ id: 'sort', op: 'classify' }, { id: 'answer', op: 'llm_call', source: 'source', system_prompt: 'Be kind.' }];
const show = (now: Memory, its: any[] = steps) => {
  vi.spyOn(agentsApi, 'memory').mockResolvedValue(now);
  const onSteps = vi.fn().mockResolvedValue(undefined), onChanged = vi.fn().mockResolvedValue(undefined);
  const { container } = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AgentMemory projectId="p" agent={{ id: 'desk', component_type: 'x.AgenticPipelineComponent', attributes: { steps: its } } as any} onSteps={onSteps} onChanged={onChanged} /></QueryClientProvider>);
  return { onSteps, onChanged, container };
};

it('sets the memory up, gives it to a step, and takes it away', async () => {
  const set = vi.spyOn(agentsApi, 'setMemory').mockResolvedValue({ ...KEPT, people: [] });
  const { onSteps } = show(NONE);
  fireEvent.click(await screen.findByRole('button', { name: 'Let it remember people' }));
  await waitFor(() => expect(onSteps).toHaveBeenCalled());
  expect(set).toHaveBeenCalledWith('p');
  const now = onSteps.mock.calls[0][0];
  expect(now[1]).toMatchObject({ op: 'tool_use_loop', mcp_servers: [{ server_resource_key: 'agent_memory' }], system_prompt: `Be kind.\n\n${TOLD}` });
  expect(now[0]).toEqual(steps[0]);
  cleanup();
  const after = show(KEPT, now);
  await screen.findByText(/It remembers people/);
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  await waitFor(() => expect(after.onSteps.mock.calls[0][0][1]).toMatchObject({ mcp_servers: [], system_prompt: 'Be kind.' }));
});

it('shows what is remembered about whom, and deletes one fact or everything', async () => {
  const forget = vi.spyOn(agentsApi, 'forget').mockResolvedValue({ ...KEPT, people: [KEPT.people[1]] });
  const sure = vi.spyOn(notifications, 'confirmDialog').mockResolvedValueOnce(false).mockResolvedValue(true);
  show(KEPT);
  await screen.findByText('U1 in Slack');
  screen.getByText(/You, and anyone/);
  fireEvent.click(screen.getByRole('button', { name: 'Delete everything about U1 in Slack' }));
  await waitFor(() => expect(sure).toHaveBeenCalledTimes(1));
  expect(forget).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Delete: Likes tea' }));
  await waitFor(() => expect(forget).toHaveBeenCalledWith('p', 'k1', 'f2'));
  await waitFor(() => expect(screen.queryByText('U1 in Slack')).toBeNull());
});

it('keeps it somewhere else', async () => {
  const set = vi.spyOn(agentsApi, 'setMemory').mockResolvedValue({ ...KEPT, where: 's3://b/m', here: false, people: [] });
  const { onChanged } = show(KEPT);
  await screen.findByText(/the folder agent_memory of this project, which never goes to GitHub/);
  fireEvent.click(screen.getByRole('button', { name: 'Change where' }));
  fireEvent.change(screen.getByLabelText('Where to keep it'), { target: { value: ' s3://b/m ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(set).toHaveBeenCalledWith('p', 's3://b/m'));
  await screen.findByText(/Kept in s3:\/\/b\/m\./);
  expect(onChanged).toHaveBeenCalled();
});

it('says why it can’t be read, and shows nothing for a library without it', async () => {
  show({ ...KEPT, people: [], problem: 'No access to the bucket.' });
  await screen.findByText('No access to the bucket.');
  expect(screen.queryByText('Nothing yet.')).toBeNull();
  cleanup();
  const { container } = show({ ...NONE, can: false });
  await waitFor(() => expect(agentsApi.memory).toHaveBeenCalled());
  expect(container.innerHTML).toBe('');
});
