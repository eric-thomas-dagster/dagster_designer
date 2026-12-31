// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useProjectStore } from '@/hooks/useProject';
import { connectionsApi, envVarsApi } from '@/services/api';

vi.mock('./KeyFromPlus', () => ({ usePlusKeys: () => [], KeyFromPlus: ({ names, onCopied }: { names: string[]; onCopied: (n: string) => void }) => <button type="button" onClick={() => onCopied(names[0])}>Copy {names.join()}</button> }));
const install = vi.fn(async (..._a: any[]) => ({ ok: false, json: async () => ({ detail: 'stop here' }) }));
vi.mock('@/lib/installViaCli', () => ({ installViaCli: (...a: any[]) => install(...a) }));
vi.mock('./Notifications', () => ({ notify: { success: vi.fn(), problem: vi.fn(), warning: vi.fn() } }));
import { ConnectionForm } from './ConnectionForm';
import { LocalAlertForm } from './LocalAlertForm';
import { WebServiceTools } from './WebServiceTools';

beforeEach(() => useProjectStore.setState({ currentProject: { id: 'p', components: [], graph: { nodes: [{ id: 'orders', node_kind: 'asset', data: { asset_key: 'orders' } }], edges: [] } } as any }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); install.mockClear(); useProjectStore.setState({ currentProject: null }); });
const show = (what: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{what}</QueryClientProvider>);

it('an alert uses a copied link by its name, and writes no other', async () => {
  vi.spyOn(envVarsApi, 'get').mockResolvedValue({ variables: [{ key: 'TELL_ME_BY_SLACK_LINK', value: 'x', is_sensitive: true }] } as any);
  const update = vi.spyOn(envVarsApi, 'update').mockResolvedValue({} as any);
  show(<LocalAlertForm taken={[]} onDone={() => {}} />);
  fireEvent.click(screen.getByText('Copy TELL_ME_BY_SLACK_LINK'));
  screen.getByText(/copied from Dagster\+/);
  fireEvent.click(screen.getByText('Add alert'));
  await waitFor(() => expect(install).toHaveBeenCalled());
  expect(JSON.parse(install.mock.calls[0][1].body).attributes.slack).toEqual({ webhook_url_env_var: 'TELL_ME_BY_SLACK_LINK' });
  expect(update.mock.calls[0][1]).toEqual([{ key: 'TELL_ME_BY_SLACK_LINK', value: 'x', is_sensitive: true }]);
  // Another way to be told has a key of its own.
  await waitFor(() => expect((screen.getByLabelText('Email') as HTMLInputElement).closest('fieldset[disabled]')).toBeNull());
  fireEvent.click(screen.getByLabelText('Email'));
  screen.getByText('Copy TELL_ME_BY_EMAIL_PASSWORD');
});

it('a web service takes a copied key by its name, and forgets it for another service', async () => {
  vi.spyOn(connectionsApi, 'webService').mockResolvedValue({ url: 'https://a.test/openapi.json', title: 'Parcels', can: [{ id: 'find', text: 'Find', looks: true, old: false }], key: { needed: true, kind: 'key', next_update: false } });
  const save = vi.spyOn(connectionsApi, 'save').mockRejectedValue(new Error('stop here'));
  show(<WebServiceTools projectId="p" onClose={() => {}} onSaved={() => {}} />);
  const look = async () => {
    fireEvent.change(screen.getByLabelText('Address of its API documentation'), { target: { value: 'a.test' } });
    fireEvent.click(screen.getByText('Look'));
    fireEvent.click(await screen.findByText('Copy PARCELS_KEY'));
  };
  await look();
  await look();
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(save.mock.calls[0][1].values).toMatchObject({ resource_key: 'parcels', key: { variable: 'PARCELS_KEY' } }));
});

it('a tool server offers the key it would be saved as', async () => {
  const field = (name: string, more = {}) => ({ name, label: name, help: '', type: 'string', required: false, secret: false, long: false, default: null, options: null, more: false, ...more });
  vi.spyOn(connectionsApi, 'form').mockResolvedValue({ fields: [field('resource_key'), field('key', { secret: true, saved: false })], values: {} } as any);
  const save = vi.spyOn(connectionsApi, 'save').mockRejectedValue(new Error('stop here'));
  show(<ConnectionForm projectId="p" componentId="web_server" title="Connect" onClose={() => {}} onSaved={() => {}} />);
  const name = await screen.findByLabelText('resource_key');
  expect(screen.queryByText(/^Copy/)).toBeNull();
  fireEvent.change(name, { target: { value: 'wiki' } });
  fireEvent.click(screen.getByText('Copy WIKI_KEY'));
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(save.mock.calls[0][1].values).toEqual({ resource_key: 'wiki', key: { variable: 'WIKI_KEY' } }));
});
