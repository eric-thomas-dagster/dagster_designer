// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const where = { is_dagster_plus: false };
const preview = vi.fn(async (_id: string, _req: any) => ({ yaml: 'type: x\n' }));
const create = vi.fn(async (_id: string, _req: any) => ({ components: [], asset_keys: ['monitor_site', 'monitor_site_published'] }));

vi.mock('@/services/api', async (real) => ({
  ...(await real<object>()),
  monitorSiteApi: {
    options: async () => ({
      default_graphql_url: 'https://acme.dagster.cloud/prod/graphql',
      protection_modes: { none: { label: 'None', help: '' }, vercel_team: { label: 'Vercel login', help: '' }, signin: { label: 'Company sign-in', help: '' } },
      targets: [{
        id: 'vercel', label: 'Vercel', protection: ['none', 'vercel_team', 'signin'],
        fields: [
          { name: 'vercel_project', label: 'Project name', required: true },
          { name: 'vercel_token_env_var', label: 'Access token', kind: 'env_var', default: 'VERCEL_TOKEN' },
        ],
      }],
    }),
    preview: (id: string, req: any) => preview(id, req),
    create: (id: string, req: any) => create(id, req),
  },
  projectsApi: { materialize: vi.fn() },
  envVarsApi: { get: async () => ({ variables: [] }) },
  connectionsApi: { keys: async () => ({ keys: [{ name: 'DAGSTER_CLOUD_API_TOKEN', filled_in: true }, { name: 'MY_TOKEN', filled_in: true }] }) },
}));
vi.mock('@/hooks/useProject', () => ({
  useProjectStore: () => ({
    currentProject: {
      id: 'p1', components: [], ...where,
      graph: { nodes: [
        { id: 'a', type: 'asset', data: { asset_key: 'raw/orders', group_name: 'ingestion' } },
        { id: 'b', type: 'asset', data: { asset_key: 'marts/revenue', group_name: 'marts' } },
      ] },
    },
    loadProject: vi.fn(async () => {}),
  }),
}));
vi.mock('./KeyFromPlus', () => ({ usePlusKeys: () => [], KeyFromPlus: () => null }));
vi.mock('./Notifications', () => ({ notify: { success: vi.fn(), error: vi.fn(), problem: vi.fn() } }));

import { PublishMonitorSiteDialog } from './PublishMonitorSiteDialog';

afterEach(() => { cleanup(); where.is_dagster_plus = false; });

const renderDialog = () => render(
  <QueryClientProvider client={new QueryClient()}>
    <PublishMonitorSiteDialog open onOpenChange={() => {}} projectId="p1" />
  </QueryClientProvider>,
);

describe('PublishMonitorSiteDialog', () => {
  it('walks site, hosting and protection and sends one wired request', async () => {
    renderDialog();
    await screen.findByDisplayValue('https://acme.dagster.cloud/prod/graphql');
    fireEvent.click(screen.getByRole('button', { name: 'ingestion' }));
    fireEvent.click(screen.getByText('marts/revenue'));
    fireEvent.click(screen.getByText('Next'));

    // Hosting: the required project name blocks Next until it is filled in
    fireEvent.click(await screen.findByText('Next'));
    expect(await screen.findByText('Project name is required.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Project name *'), { target: { value: 'acme-monitor' } });
    fireEvent.click(screen.getByText('Next'));

    // Protection: company sign-in needs a domain
    fireEvent.click(await screen.findByText('Company sign-in'));
    fireEvent.change(screen.getByLabelText('Allowed email domains'), { target: { value: 'acme.com, acme.io' } });
    fireEvent.click(screen.getByText('Next'));

    await waitFor(() => expect(preview).toHaveBeenCalled());
    const req = preview.mock.calls[0][1];
    expect(req.selection).toEqual({ keys: ['marts/revenue'], groups: ['ingestion'] });
    expect(req.target_config).toEqual({ vercel_project: 'acme-monitor', vercel_token_env_var: 'VERCEL_TOKEN' });
    expect(req.protection.mode).toBe('signin');
    expect(req.protection.allowed_email_domains).toEqual(['acme.com', 'acme.io']);

    fireEvent.click(await screen.findByText('Add to project'));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(await screen.findByText('Materialize now')).toBeTruthy();
  });

  it('warns when a credential field holds a value instead of a variable name', async () => {
    where.is_dagster_plus = true;
    renderDialog();
    const token = await screen.findByLabelText('Dagster API token');
    fireEvent.change(token, { target: { value: 'dg-user-token-abc123' } });
    expect(screen.getByText(/looks like a value, not a variable name/)).toBeTruthy();
    fireEvent.click(screen.getByText('Next'));
    expect(screen.getByText('The Dagster token must be an environment variable name.')).toBeTruthy();
  });

  it('offers the saved keys of a project on this computer', async () => {
    renderDialog();
    const token = within(await screen.findByRole('group', { name: 'Dagster API token' })).getByRole<HTMLSelectElement>('combobox');
    expect(token.value).toBe('DAGSTER_CLOUD_API_TOKEN');
    await screen.findByRole('option', { name: 'MY_TOKEN' });
    fireEvent.change(token, { target: { value: 'MY_TOKEN' } });
    expect(token.value).toBe('MY_TOKEN');
  });
});
