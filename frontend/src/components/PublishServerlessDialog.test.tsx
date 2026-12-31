// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { agentToolsApi, envVarsApi, projectsApi } from '@/services/api';

vi.mock('./DagsterPlusSignIn', () => ({ DagsterPlusSignIn: () => null, useDagsterPlusSession: () => ({ session: { signed_in: true, organization: 'acme', region: 'us' } }) }));
vi.mock('./GitHubSignIn', () => ({ GitHubSignIn: () => null }));
vi.mock('./PlusReady', () => ({ PlusReady: () => null, usePlusReady: () => ({ stops: false }) }));
import { PublishServerlessDialog } from './PublishServerlessDialog';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const open = async (deployments: string[], last_published: string | null) => {
  vi.spyOn(projectsApi, 'publishWays').mockResolvedValue({ directly: true, set_up: false } as any);
  vi.spyOn(agentToolsApi, 'list').mockResolvedValue({ servers: [] } as any);
  vi.spyOn(envVarsApi, 'keys').mockResolvedValue({ keys: [], location_name: null });
  vi.spyOn(agentToolsApi, 'deployments').mockResolvedValue({ organization: 'acme', deployments, chosen: deployments[0], last_published });
  render(<QueryClientProvider client={new QueryClient()}><PublishServerlessDialog open onOpenChange={() => {}} projectId="p" projectName="Demo" /></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('radio', { name: /Straight from this computer/ }));
  const place = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Deployment' });
  await waitFor(() => expect(envVarsApi.keys).toHaveBeenCalled());
  return place;
};
const publish = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Publish' });

it('has the person choose between deployments', async () => {
  const place = await open(['prod', 'staging'], null);
  expect(place.value).toBe('');
  expect(publish().disabled).toBe(true);
  fireEvent.change(place, { target: { value: 'staging' } });
  await waitFor(() => expect(publish().disabled).toBe(false));
});

it('starts with where it was published last, or the only one there is', async () => {
  await waitFor(async () => expect((await open(['prod', 'staging'], 'staging')).value).toBe('staging'));
  cleanup();
  const place = await open(['main'], null);
  await waitFor(() => expect(place.value).toBe('main'));
  await waitFor(() => expect(publish().disabled).toBe(false));
});
